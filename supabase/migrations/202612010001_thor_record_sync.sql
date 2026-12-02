BEGIN;

-- Apply to an isolated or newly approved project. Legacy thor_documents is untouched.
CREATE SCHEMA IF NOT EXISTS thor_private;
REVOKE ALL ON SCHEMA thor_private FROM PUBLIC, anon, authenticated;

CREATE TABLE thor_private.watermarks (
  owner_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  value bigint NOT NULL DEFAULT 0
);

CREATE TABLE thor_private.records (
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope IN ('thor-app-v1', 'thor-phase1-v1')),
  kind text NOT NULL CHECK (kind IN ('workout', 'set', 'entry', 'preference', 'coaching')),
  record_id text NOT NULL CHECK (char_length(record_id) BETWEEN 1 AND 160),
  revision bigint NOT NULL CHECK (revision > 0),
  cursor bigint NOT NULL CHECK (cursor > 0),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND
    octet_length(payload::text) <= CASE WHEN kind = 'coaching' THEN 4194304 ELSE 131072 END),
  PRIMARY KEY (owner_id, scope, kind, record_id)
);
CREATE INDEX thor_records_pull ON thor_private.records(owner_id, scope, cursor);
CREATE UNIQUE INDEX thor_workout_slot ON thor_private.records(owner_id, scope, (payload->>'slot'))
  WHERE kind = 'workout' AND payload->>'slot' IS NOT NULL;
CREATE UNIQUE INDEX thor_set_identity ON thor_private.records(owner_id, scope, (payload->>'id'))
  WHERE kind = 'set';

CREATE TABLE thor_private.receipts (
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  op_id uuid NOT NULL,
  fingerprint bytea NOT NULL,
  applied_revision bigint,
  applied_cursor bigint,
  conflict_outcome jsonb,
  PRIMARY KEY (owner_id, op_id)
);

ALTER TABLE thor_private.watermarks ENABLE ROW LEVEL SECURITY;
ALTER TABLE thor_private.records ENABLE ROW LEVEL SECURITY;
ALTER TABLE thor_private.receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY thor_records_owner ON thor_private.records
  FOR SELECT TO authenticated USING (owner_id = (SELECT auth.uid()));
CREATE POLICY thor_watermarks_owner ON thor_private.watermarks
  FOR SELECT TO authenticated USING (owner_id = (SELECT auth.uid()));
CREATE POLICY thor_receipts_owner ON thor_private.receipts
  FOR SELECT TO authenticated USING (owner_id = (SELECT auth.uid()));
REVOKE ALL ON ALL TABLES IN SCHEMA thor_private FROM PUBLIC, anon, authenticated;

CREATE FUNCTION thor_private.record_json(row_value thor_private.records)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT jsonb_build_object('type', row_value.kind, 'id', row_value.record_id, 'revision', row_value.revision,
                            'cursor', row_value.cursor, 'payload', row_value.payload)
$$;

-- Validate the wire shape before data can enter the private owner partition.
CREATE FUNCTION thor_private.valid_record(kind text, record_id text, data jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  part jsonb;
  field text;
  review jsonb;
  week_start date;
  effective text;
BEGIN
  IF jsonb_typeof(data) IS DISTINCT FROM 'object' OR
    octet_length(data::text) > (CASE WHEN kind = 'coaching' THEN 4194304 ELSE 131072 END) THEN RETURN false; END IF;
  IF kind <> 'set' AND (data->>'id' IS DISTINCT FROM record_id OR record_id !~ '^[a-z0-9-]{1,120}$') THEN
    RETURN false;
  END IF;
  CASE kind
    WHEN 'workout' THEN
      IF NOT coalesce((data->>'date') ~ '^\d{4}-\d{2}-\d{2}$' AND
          (data->>'date')::date::text = data->>'date' AND jsonb_typeof(data->'day') = 'number' AND
          (data->>'day') ~ '^[0-6]$' AND jsonb_typeof(data->'name') = 'string' AND
          jsonb_typeof(data->'phase') = 'string' AND jsonb_typeof(data->'createdAt') = 'string' AND
          data->>'status' IN ('in-progress','complete') AND jsonb_typeof(data->'plan') = 'array' AND
          (NOT data ? 'prescriptionId' OR coalesce((data->>'prescriptionId') ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$', false)) AND
          (NOT data ? 'slot' OR jsonb_typeof(data->'slot') = 'string' AND
            data->>'slot' = (data->>'date') || '-' || (data->>'day')), false) THEN RETURN false; END IF;
      FOR part IN SELECT value FROM jsonb_array_elements(data->'plan') LOOP
        IF NOT coalesce(jsonb_typeof(part) = 'object' AND jsonb_typeof(part->'exercise') = 'string' AND
            jsonb_typeof(part->'range') = 'string' AND jsonb_typeof(part->'numbers') = 'array', false) THEN RETURN false; END IF;
        IF jsonb_array_length(part->'numbers') = 0 OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(part->'numbers') n
          WHERE jsonb_typeof(n) <> 'number' OR n::text !~ '^[1-9][0-9]{0,8}$'
        ) OR (SELECT count(DISTINCT n) FROM jsonb_array_elements(part->'numbers') n) <> jsonb_array_length(part->'numbers')
          THEN RETURN false; END IF;
      END LOOP;
      RETURN true;
    WHEN 'set' THEN
      IF NOT coalesce((data->>'id') ~ '^[a-z0-9-]{1,120}$' AND (data->>'sessionId') ~ '^[a-z0-9-]{1,120}$' AND
          jsonb_typeof(data->'group') = 'number' AND (data->>'group') ~ '^[0-9]{1,9}$' AND
          jsonb_typeof(data->'set') = 'number' AND (data->>'set') ~ '^[1-9][0-9]{0,8}$' AND
          jsonb_typeof(data->'done') = 'boolean' AND
          record_id = (data->>'sessionId') || '/' || (data->>'group') || '/' || (data->>'set'), false) THEN RETURN false; END IF;
      FOREACH field IN ARRAY ARRAY['w','r','rir'] LOOP
        IF NOT coalesce(jsonb_typeof(data->field) IN ('number','null'), false) THEN RETURN false; END IF;
      END LOOP;
      IF data ? 'rpe' AND jsonb_typeof(data->'rpe') IS DISTINCT FROM 'null' THEN
        IF jsonb_typeof(data->'rpe') IS DISTINCT FROM 'number' OR (data->>'rpe')::numeric NOT BETWEEN 1 AND 10 THEN
          RETURN false;
        END IF;
      END IF;
      IF data ? 'skipped' AND (jsonb_typeof(data->'skipped') IS DISTINCT FROM 'boolean' OR
        (data->'skipped' = 'true'::jsonb AND data->'done' = 'true'::jsonb)) THEN RETURN false; END IF;
      RETURN true;
    WHEN 'entry' THEN
      IF NOT coalesce(data->>'collection' IN ('meals','walks','measurements','checkins') AND
          jsonb_typeof(data->'createdAt') = 'string' AND jsonb_typeof(data->'data') = 'object' AND
          (data->'data'->>'date') ~ '^\d{4}-\d{2}-\d{2}$' AND
          (data->'data'->>'date')::date::text = data->'data'->>'date' AND
          (NOT data ? 'order' OR jsonb_typeof(data->'order') = 'number' AND (data->>'order') ~ '^-?[0-9]{1,15}$'), false)
        THEN RETURN false; END IF;
      IF EXISTS (SELECT 1 FROM jsonb_each(data->'data') kv WHERE jsonb_typeof(kv.value) IN ('array','object')) THEN RETURN false; END IF;
      IF data->>'collection' = 'meals' THEN
        FOREACH field IN ARRAY ARRAY['cal','p','c','f'] LOOP
          IF jsonb_typeof(data->'data'->field) IS DISTINCT FROM 'number' THEN RETURN false; END IF;
        END LOOP;
      END IF;
      RETURN true;
    WHEN 'preference' THEN
      RETURN coalesce(CASE WHEN record_id = 'start' THEN (data->>'value') ~ '^\d{4}-\d{2}-\d{2}$' AND
        (data->>'value')::date::text = data->>'value'
        ELSE record_id IN ('cal','p','c','f','weight','waist','neck') AND jsonb_typeof(data->'value') = 'number' END, false);
    WHEN 'coaching' THEN
      IF jsonb_typeof(data->'records') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
      IF record_id = 'profile' THEN
        RETURN coalesce(jsonb_array_length(data->'records') = 1 AND data#>>'{records,0,id}' = 'profile' AND
          jsonb_typeof(data#>'{records,0,value,confirmedAt}') = 'string', false);
      END IF;
      IF record_id !~ '^review-\d{4}-\d{2}-\d{2}$' OR
        (SELECT count(DISTINCT value->>'id') FROM jsonb_array_elements(data->'records')) <> jsonb_array_length(data->'records')
        THEN RETURN false; END IF;
      week_start := substring(record_id FROM 8)::date;
      effective := (week_start + 7)::text;
      SELECT value INTO review FROM jsonb_array_elements(data->'records') WHERE value->>'id' = record_id;
      IF NOT coalesce(review->>'weekStart' = week_start::text AND
        review#>>'{targetPeriod,startDate}' = effective AND review#>>'{targetPeriod,endDateExclusive}' = (week_start + 14)::text AND
        review->>'state' IN ('pending','approved','rejected','rolled-back') AND
        jsonb_typeof(review->'reviewedAt') = 'string' AND
        (review#>>'{basis,packetId}') ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' AND
        (review#>>'{basis,subjectRef}') ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' AND
        jsonb_typeof(review->'evidence') = 'array', false) THEN RETURN false; END IF;
      FOR part IN SELECT value FROM jsonb_array_elements(data->'records') WHERE value->>'id' <> record_id LOOP
        IF part->>'id' = 'schedule-' || effective THEN
          IF NOT (part ? 'proposalId') OR (part->>'proposalId' IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(data->'records') proposal
              WHERE proposal->>'id' = part->>'proposalId' AND proposal->>'state' = 'approved' AND proposal ? 'proposal'
          )) THEN RETURN false; END IF;
        ELSIF NOT coalesce((part->>'id') ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' AND
          part#>>'{proposal,proposalId}' = part->>'id' AND part#>>'{proposal,period,startDate}' = effective AND
          part->>'weekStart' = week_start::text AND part->>'state' IN ('approved','rejected','rolled-back') AND
          jsonb_typeof(part->'reason') = 'string' AND jsonb_typeof(part->'reviewedAt') = 'string' AND
          (jsonb_typeof(part->'version') = 'null' OR jsonb_typeof(part->'version') = 'number' AND
            (part->>'version') ~ '^[1-9][0-9]{0,14}$'), false) THEN RETURN false;
        END IF;
      END LOOP;
      RETURN true;
    ELSE RETURN false;
  END CASE;
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
  RETURN false;
END;
$$;

CREATE FUNCTION public.thor_sync_push_v1(p_mutations jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  caller uuid := auth.uid();
  mutation jsonb;
  change_scope text;
  kind_name text;
  record_key text;
  body jsonb;
  operation uuid;
  base_revision bigint;
  stamp bigint;
  saved thor_private.records%ROWTYPE;
  parent thor_private.records%ROWTYPE;
  prior thor_private.receipts%ROWTYPE;
  fingerprint bytea;
  reason text;
  header jsonb;
  outcome jsonb;
  results jsonb := '[]';
BEGIN
  IF caller IS NULL THEN RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501'; END IF;
  IF jsonb_typeof(p_mutations) IS DISTINCT FROM 'array' OR jsonb_array_length(p_mutations) NOT BETWEEN 1 AND 32
     OR octet_length(p_mutations::text) > 4194304 THEN
    RAISE EXCEPTION 'Invalid batch' USING ERRCODE = '22023';
  END IF;
  INSERT INTO thor_private.watermarks(owner_id) VALUES (caller) ON CONFLICT DO NOTHING;
  -- Lock order and cursor assignment are shared by all writers for this owner.
  PERFORM 1 FROM thor_private.watermarks WHERE owner_id = caller FOR UPDATE;
  FOR mutation IN SELECT value FROM jsonb_array_elements(p_mutations) LOOP
    change_scope := mutation->>'scope';
    kind_name := mutation->>'type';
    record_key := mutation->>'id';
    body := mutation->'payload';
    IF NOT coalesce(change_scope IN ('thor-app-v1','thor-phase1-v1') AND
      kind_name IN ('workout','set','entry','preference','coaching') AND char_length(record_key) BETWEEN 1 AND 160 AND
      (mutation->>'opId') ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' AND
      (mutation->>'baseRevision') ~ '^[0-9]{1,15}$', false) THEN
      RAISE EXCEPTION 'Invalid mutation envelope' USING ERRCODE = '22023';
    END IF;
    operation := (mutation->>'opId')::uuid;
    base_revision := (mutation->>'baseRevision')::bigint;
    fingerprint := sha256(convert_to(mutation::text, 'UTF8'));
    header := jsonb_build_object('opId', operation, 'type', kind_name, 'id', record_key);
    SELECT * INTO prior FROM thor_private.receipts WHERE owner_id = caller AND op_id = operation;
    IF FOUND THEN
      IF prior.fingerprint IS DISTINCT FROM fingerprint THEN
        RAISE EXCEPTION 'Mutation ID already used with another payload' USING ERRCODE = '22023';
      END IF;
      outcome := coalesce(prior.conflict_outcome, header || jsonb_build_object('status', 'applied', 'record',
        jsonb_build_object('type', kind_name, 'id', record_key, 'revision', prior.applied_revision,
          'cursor', prior.applied_cursor, 'payload', body)));
      results := results || jsonb_build_array(outcome);
      CONTINUE;
    END IF;

    SELECT * INTO saved FROM thor_private.records
      WHERE owner_id = caller AND scope = change_scope AND kind = kind_name AND record_id = record_key;
    reason := NULL;
    IF NOT thor_private.valid_record(kind_name, record_key, body) THEN
      reason := 'invalid';
    ELSIF coalesce(saved.revision, 0) <> base_revision THEN
      reason := 'revision';
    ELSIF kind_name = 'coaching' AND saved.revision IS NOT NULL THEN
      IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(saved.payload->'records') previous
          WHERE previous ? 'proposal' AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(body->'records') incoming
              WHERE incoming->>'id' = previous->>'id' AND incoming->'proposal' = previous->'proposal'
          )
      ) THEN reason := 'identity'; END IF;
    ELSIF kind_name = 'workout' THEN
      IF saved.revision IS NOT NULL AND (
        saved.payload->'plan' IS DISTINCT FROM body->'plan' OR
        saved.payload->'prescriptionId' IS DISTINCT FROM body->'prescriptionId' OR
        saved.payload->'date' IS DISTINCT FROM body->'date' OR
        saved.payload->'day' IS DISTINCT FROM body->'day' OR
        saved.payload->'slot' IS DISTINCT FROM body->'slot'
      ) THEN reason := 'identity';
      ELSIF body->>'slot' IS NOT NULL THEN
        SELECT * INTO parent FROM thor_private.records r
          WHERE r.owner_id = caller AND r.scope = change_scope AND r.kind = 'workout'
            AND r.record_id <> record_key AND r.payload->>'slot' = body->>'slot';
        IF FOUND THEN reason := 'slot'; END IF;
      END IF;
    ELSIF kind_name = 'set' THEN
      SELECT * INTO parent FROM thor_private.records
        WHERE owner_id = caller AND scope = change_scope AND kind = 'workout' AND record_id = body->>'sessionId';
      IF parent.revision IS NULL THEN reason := 'parent';
      ELSIF NOT coalesce((parent.payload->'plan'->((body->>'group')::integer)->'numbers') @> jsonb_build_array(body->'set'), false) THEN
        reason := 'invalid';
      ELSIF saved.revision IS NOT NULL AND saved.payload->'id' IS DISTINCT FROM body->'id' OR EXISTS (
        SELECT 1 FROM thor_private.records r WHERE r.owner_id = caller AND r.scope = change_scope AND r.kind = 'set'
          AND r.record_id <> record_key AND r.payload->>'id' = body->>'id'
      ) THEN reason := 'identity';
      END IF;
    END IF;
    IF reason IS NULL THEN
      UPDATE thor_private.watermarks SET value = value + 1 WHERE owner_id = caller RETURNING value INTO stamp;
      INSERT INTO thor_private.records(owner_id, scope, kind, record_id, revision, cursor, payload)
        VALUES (caller, change_scope, kind_name, record_key, base_revision + 1, stamp, body)
        ON CONFLICT (owner_id, scope, kind, record_id) DO UPDATE
        SET revision = excluded.revision, cursor = excluded.cursor, payload = excluded.payload
        RETURNING * INTO saved;
      INSERT INTO thor_private.receipts(owner_id, op_id, fingerprint, applied_revision, applied_cursor)
        VALUES (caller, operation, fingerprint, saved.revision, saved.cursor);
      outcome := header || jsonb_build_object('status', 'applied', 'record', thor_private.record_json(saved));
    ELSE
      outcome := header || jsonb_build_object('status', 'conflict', 'reason', reason, 'record',
        CASE WHEN saved.revision IS NULL THEN NULL ELSE thor_private.record_json(saved) END);
      IF reason = 'slot' THEN outcome := outcome || jsonb_build_object('related', thor_private.record_json(parent)); END IF;
      INSERT INTO thor_private.receipts(owner_id, op_id, fingerprint, conflict_outcome)
        VALUES (caller, operation, fingerprint, outcome);
    END IF;
    results := results || jsonb_build_array(outcome);
  END LOOP;
  RETURN results;
END;
$$;

CREATE FUNCTION thor_private.pull_records(p_scope text, p_after bigint, include_coaching boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  caller uuid := auth.uid();
BEGIN
  IF caller IS NULL THEN RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501'; END IF;
  IF NOT coalesce(p_scope IN ('thor-app-v1','thor-phase1-v1') AND p_after >= 0, false) THEN
    RAISE EXCEPTION 'Invalid scope or cursor' USING ERRCODE = '22023';
  END IF;
  RETURN (SELECT coalesce(jsonb_agg(thor_private.record_json(r) ORDER BY r.cursor), '[]'::jsonb)
    FROM (
      SELECT owner_id, scope, kind, record_id, revision, cursor, payload FROM (
        SELECT r.*, sum(octet_length(payload::text)) OVER (ORDER BY cursor) AS bytes,
          row_number() OVER (ORDER BY cursor) AS position
        FROM (SELECT * FROM thor_private.records WHERE owner_id = caller AND scope = p_scope AND cursor > p_after
          AND (include_coaching OR kind <> 'coaching') ORDER BY cursor LIMIT 100) r
      ) page WHERE NOT include_coaching OR bytes <= 4194304 OR position = 1
    ) r);
END;
$$;

CREATE FUNCTION public.thor_sync_pull_v1(p_scope text, p_after bigint DEFAULT 0)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT thor_private.pull_records(p_scope, p_after, false)
$$;

CREATE FUNCTION public.thor_sync_pull_v2(p_scope text, p_after bigint DEFAULT 0)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT thor_private.pull_records(p_scope, p_after, true)
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA thor_private FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.thor_sync_push_v1(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.thor_sync_pull_v1(text, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.thor_sync_pull_v2(text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.thor_sync_push_v1(jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.thor_sync_pull_v1(text, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.thor_sync_pull_v2(text, bigint) TO authenticated;

COMMIT;
