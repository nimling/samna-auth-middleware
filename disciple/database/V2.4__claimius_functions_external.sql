DROP FUNCTION IF EXISTS claimius.get_retention();
DROP FUNCTION IF EXISTS claimius.update_retention(TEXT, INTEGER);
DROP FUNCTION IF EXISTS claimius.upsert_retention(TEXT, INTEGER, TEXT);
DROP FUNCTION IF EXISTS claimius.delete_expired(TEXT);
DROP FUNCTION IF EXISTS claimius.delete_expired_audit(INTERVAL);
DROP FUNCTION IF EXISTS claimius.delete_expired_notification(INTERVAL);
DROP FUNCTION IF EXISTS claimius.get_expired(TEXT, TEXT, INTEGER);
DROP FUNCTION IF EXISTS claimius.get_expired_audit(INTERVAL, TEXT, INTEGER);
DROP FUNCTION IF EXISTS claimius.delete_exported(TEXT, UUID, TEXT, TEXT, TEXT[], BOOLEAN);
DROP FUNCTION IF EXISTS claimius.delete_exported_audit(TEXT[]);
DROP FUNCTION IF EXISTS claimius.get_locations(UUID, INTEGER);

DROP FUNCTION IF EXISTS claimius.get_access(UUID, UUID, UUID, TEXT, INTEGER);

DROP FUNCTION IF EXISTS claimius.get_access(UUID, UUID, TEXT, INTEGER);
CREATE OR REPLACE FUNCTION claimius.get_access(
    p_user_id          UUID,
    p_object_id        UUID,
    p_object_type      TEXT,
    p_required_access  INTEGER DEFAULT 0
) RETURNS TABLE (
                    user_object_id      UUID,
                    user_claim_id       UUID,
                    claim_id            UUID,
                    claim_name          TEXT,
                    sa_access           INTEGER,
                    scope               JSONB,
                    sa_owner_id         UUID,
                    sa_root_id          UUID,
                    sa_location_id      UUID,
                    direct_grant        BOOLEAN,
                    level          INTEGER
                ) AS $$
DECLARE
    v_pair RECORD;
BEGIN
    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    SELECT s.* INTO v_pair FROM claimius._settle_pair(p_user_id, p_object_type, p_object_id) s;

    IF v_pair.grants IS NOT NULL AND (v_pair.sa_access & p_required_access) = p_required_access THEN
        RETURN QUERY
            SELECT
                claimius.composite_id(p_user_id::TEXT, p_object_type, p_object_id::TEXT),
                best.user_claim_id,
                best.claim_id,
                best.claim_name,
                best.access_bits,
                v_pair.scope,
                v_pair.sa_owner_id,
                v_pair.sa_owner_root_id,
                v_pair.sa_location_id,
                FALSE,
                best.grant_level
            FROM claimius._best_grant(v_pair.grants, p_required_access) best;
        IF FOUND THEN
            RETURN;
        END IF;
    END IF;

    IF v_pair.direct_grant AND (v_pair.sa_access & p_required_access) = p_required_access THEN
        RETURN QUERY
            SELECT
                claimius.composite_id(p_user_id::TEXT, p_object_type, p_object_id::TEXT),
                NULL::UUID,
                NULL::UUID,
                'direct'::TEXT,
                v_pair.sa_access,
                v_pair.scope,
                v_pair.sa_owner_id,
                v_pair.sa_owner_root_id,
                v_pair.sa_location_id,
                TRUE,
                0;
        RETURN;
    END IF;

    IF NOT v_pair.settled THEN
        RETURN QUERY
            SELECT d.user_object_id, d.user_claim_id, d.claim_id, d.claim_name, d.sa_access, d.scope, d.sa_owner_id, d.sa_root_id, d.sa_location_id, d.direct_grant, d.level FROM claimius.get_direct_access(p_user_id, p_object_id, p_object_type, p_required_access, FALSE, FALSE) d;
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_access(UUID, UUID, TEXT, INTEGER) IS 'Strongest active claim based grant for one (user, object) whose mask covers p_required_access: the user row, then the point settle and the read of the pair with its object_info row in one pass through _settle_pair, and the grant chosen from the pair, or, when no claim grant covers p_required_access, the creator''s direct_grant with no user_claim_id and claim_name direct. Only when the settle was skipped on a lock and the pair gives nothing does it walk the ancestors through get_direct_access. user_claim_id is the actor token for follow-on writes; for the anonymous user it is the grant of the user who made the claim public. sa_root_id is the owning organization root, suitable for FK to claimius.organization on follow-on claim and claim_object writes. A user of type guest is answered like any user: exactly what its claims grant. A request without a credential acts as the anonymous user, anonymous_user_id(), answered like any user from its grants; a grant whose options.samk names a code counts only while the request presents it in claimius.samk.';

DROP FUNCTION IF EXISTS claimius.get_direct_access(UUID, UUID, UUID, TEXT);

DROP FUNCTION IF EXISTS claimius.get_direct_access(UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS claimius.get_direct_access(UUID, UUID, TEXT, INTEGER, BOOLEAN);
CREATE OR REPLACE FUNCTION claimius.get_direct_access(
    p_user_id       UUID,
    p_object_id     UUID,
    p_object_type   TEXT,
    p_required      INTEGER DEFAULT 0,
    p_raise         BOOLEAN DEFAULT FALSE,
    p_settle        BOOLEAN DEFAULT TRUE
) RETURNS TABLE (
                    user_object_id      UUID,
                    user_claim_id       UUID,
                    claim_id            UUID,
                    claim_name          TEXT,
                    sa_access           INTEGER,
                    scope               JSONB,
                    sa_owner_id         UUID,
                    sa_root_id          UUID,
                    sa_location_id      UUID,
                    direct_grant        BOOLEAN,
                    level          INTEGER
                ) AS $$
DECLARE
    v_exists   BOOLEAN;
    v_has_soft BOOLEAN;
BEGIN
    IF p_settle THEN
        PERFORM claimius.reconcile_if_pending(p_user_id, p_object_type, p_object_id);
    END IF;

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    IF p_object_type = 'claimius.samna_user' AND p_object_id = p_user_id THEN
        RETURN QUERY
            SELECT
                claimius.composite_id(p_user_id::TEXT, p_object_type, p_object_id::TEXT),
                uc.id,
                uc.claim_id,
                'self'::TEXT,
                15,
                NULL::JSONB,
                uc.sa_owner_id,
                c.sa_root_id,
                NULL::UUID,
                TRUE,
                0
            FROM claimius.user_claim uc
            JOIN claimius.claim c
              ON c.id = uc.claim_id
             AND c.sa_deleted_at IS NULL
            WHERE uc.user_id = p_user_id
              AND uc.sa_deleted_at IS NULL
              AND (uc.starts_at IS NULL OR uc.starts_at <= now())
              AND (uc.ends_at IS NULL OR uc.ends_at > now())
            ORDER BY uc.sa_created_at ASC
            LIMIT 1;
        RETURN;
    END IF;

    RETURN QUERY
        WITH anc AS MATERIALIZED (
            SELECT DISTINCT a.object_type, a.object_id, a.hop
            FROM claimius.get_ancestors(p_object_type, p_object_id) a
        ),
        fields AS (
            SELECT coalesce(array_agg(pa.attname::TEXT), '{}'::TEXT[]) AS names
            FROM pg_attribute pa
            WHERE pa.attrelid = to_regclass(p_object_type)
              AND pa.attnum > 0
              AND NOT pa.attisdropped
        ),
        held AS MATERIALIZED (
            SELECT CASE WHEN uc.user_id = claimius.anonymous_user_id() THEN uc.sa_created_by ELSE uc.id END AS user_claim_id, c.id AS claim_id, c.name, c.sa_access, c.inherits, c.level
            FROM claimius.user_claim uc
                     JOIN claimius.claim c
                          ON c.id = uc.claim_id
                              AND c.sa_deleted_at IS NULL
            WHERE uc.user_id = p_user_id
              AND (uc.options -> 'samk' IS NULL OR uc.options -> 'samk' ->> 'hash' = current_setting('claimius.samk', TRUE))
              AND uc.sa_deleted_at IS NULL
              AND (uc.starts_at IS NULL OR uc.starts_at <= now())
              AND (uc.ends_at IS NULL OR uc.ends_at > now())
        ),
        derivations AS (
            SELECT h.user_claim_id, h.claim_id, h.name, a.hop,
                   claimius._effective_access(h.sa_access, co.sa_access) AS e,
                   co.scope, co.sa_owner_id, co.sa_root_id, h.level AS lvl
            FROM anc a
                     JOIN claimius.claim_object co
                          ON TRUE
                              AND co.object_type = a.object_type
                              AND co.object_id = a.object_id
                              AND co.sa_deleted_at IS NULL
                     JOIN held h ON h.claim_id = co.claim_id
            WHERE a.hop = 0 OR (h.inherits AND co.inherits)

            UNION ALL

            SELECT h.user_claim_id, h.claim_id, h.name, a.hop,
                   CASE WHEN h.level > cb.level THEN claimius._effective_access(h.sa_access, link.sa_access)
                        WHEN cb.level > h.level THEN claimius._effective_access(cb.sa_access, co.sa_access)
                        ELSE (claimius._effective_access(h.sa_access, link.sa_access)
                                & claimius._effective_access(cb.sa_access, co.sa_access) & ~16)
                             | ((claimius._effective_access(h.sa_access, link.sa_access)
                                | claimius._effective_access(cb.sa_access, co.sa_access)) & 16) END,
                   co.scope, co.sa_owner_id, co.sa_root_id, greatest(h.level, cb.level)
            FROM anc a
                     JOIN claimius.claim_object co
                          ON TRUE
                              AND co.object_type = a.object_type
                              AND co.object_id = a.object_id
                              AND co.sa_deleted_at IS NULL
                     JOIN claimius.claim cb
                          ON cb.id = co.claim_id
                              AND cb.sa_deleted_at IS NULL
                              AND cb.inherits
                     JOIN claimius.claim_object link
                          ON link.object_type = 'claimius.claim'
                              AND link.object_id = co.claim_id
                              AND link.sa_deleted_at IS NULL
                              AND link.inherits
                     JOIN held h ON h.claim_id = link.claim_id
            WHERE (a.hop = 0 OR co.inherits)
              AND p_object_type <> 'claimius.claim'
        ),
        settled AS (
            SELECT g.grant,
                   (g.grant ->> 'access')::INTEGER AS access,
                   (g.grant ->> 'hop')::INTEGER AS hop,
                   (g.grant ->> 'user_claim_id')::UUID AS user_claim_id
            FROM (
                SELECT jsonb_array_elements(claimius._apply_denies(
                    (SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'user_claim_id', d.user_claim_id, 'claim_id', d.claim_id, 'claim_name', d.name, 'hop', d.hop,
                        'sa_owner_id', d.sa_owner_id, 'sa_root_id', d.sa_root_id, 'level', d.lvl,
                        'access', d.e & ~16, 'scope', d.scope,
                        'tree_type', CASE WHEN d.hop = 0 THEN 'direct' ELSE 'tree' END)), '[]'::JSONB)
                     FROM derivations d WHERE (d.e & 16) = 0),
                    (SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'level', d.lvl, 'access', d.e & 15, 'scope', d.scope,
                        'tree_type', CASE WHEN d.hop = 0 THEN 'direct' ELSE 'tree' END)), '[]'::JSONB)
                     FROM derivations d WHERE (d.e & 16) <> 0),
                    FALSE,
                    (SELECT f.names FROM fields f)
                ) -> 'grants') AS grant
            ) g
        )
        SELECT
            claimius.composite_id(p_user_id::TEXT, p_object_type, p_object_id::TEXT),
            s.user_claim_id,
            (s.grant ->> 'claim_id')::UUID,
            s.grant ->> 'claim_name',
            s.access,
            s.grant -> 'scope',
            (s.grant ->> 'sa_owner_id')::UUID,
            (s.grant ->> 'sa_root_id')::UUID,
            NULL::UUID,
            FALSE,
            coalesce((s.grant ->> 'level')::INTEGER, 0)
        FROM settled s
        WHERE s.access <> 0
          AND (s.access & p_required) = p_required
        ORDER BY s.hop ASC, claimius._popcount(s.access) DESC, s.user_claim_id ASC
        LIMIT 1;

    IF FOUND OR NOT p_raise THEN
        RETURN;
    END IF;

    IF p_object_type = 'claimius.samna_user' THEN
        SELECT EXISTS (
            SELECT 1 FROM claimius.samna_user
            WHERE user_id = p_object_id
              AND sa_deleted_at IS NULL
        ) INTO v_exists;
    ELSE
        SELECT has_sa_deleted_at INTO v_has_soft
        FROM claimius.table_info
        WHERE object_type = p_object_type;

        IF v_has_soft IS NULL THEN
            v_exists := FALSE;
        ELSIF v_has_soft THEN
            EXECUTE format(
                'SELECT EXISTS (SELECT 1 FROM %I.%I WHERE id = $1 AND sa_deleted_at IS NULL)',
                split_part(p_object_type, '.', 1), split_part(p_object_type, '.', 2)
            ) USING p_object_id INTO v_exists;
        ELSE
            EXECUTE format(
                'SELECT EXISTS (SELECT 1 FROM %I.%I WHERE id = $1)',
                split_part(p_object_type, '.', 1), split_part(p_object_type, '.', 2)
            ) USING p_object_id INTO v_exists;
        END IF;
    END IF;

    IF v_exists THEN
        RAISE EXCEPTION 'no access' USING ERRCODE = 'P0403';
    ELSE
        RAISE EXCEPTION 'not found' USING ERRCODE = 'P0404';
    END IF;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_direct_access(UUID, UUID, TEXT, INTEGER, BOOLEAN, BOOLEAN) IS 'Locates the closest, strongest user_claim the user holds related to the given object via ancestor walk, directly or through composition, with the binding narrowing its claim and the user''s denies subtracted by class. A grant whose options.samk names a code counts only while the request presents it in claimius.samk; a grant of the anonymous user, anonymous_user_id(), carries the grant''s sa_created_by as its actor token. The walk of the gate when the point settle was skipped on a lock. VOLATILE: with p_settle it settles through reconcile_if_pending.';

DROP FUNCTION IF EXISTS claimius.get_objects(UUID, UUID, TEXT, INTEGER);
DROP FUNCTION IF EXISTS claimius.get_objects(UUID, TEXT, INTEGER);

CREATE OR REPLACE FUNCTION claimius.get_objects(
    p_user_id          UUID,
    p_object_type      TEXT,
    p_required_access  INTEGER DEFAULT 0,
    p_after            UUID DEFAULT NULL,
    p_limit            INTEGER DEFAULT NULL
) RETURNS TABLE(
                   object_id           UUID,
                   user_claim_id       UUID,
                   claim_id            UUID,
                   claim_name          TEXT,
                   sa_access           INTEGER,
                   scope               JSONB,
                   sa_owner_id         UUID,
                   sa_location_id      UUID,
                   sa_root_id          UUID,
                   sa_name             TEXT,
                   sa_description      TEXT,
                   sa_link             TEXT,
                   direct_grant        BOOLEAN
               ) AS $$
BEGIN
    PERFORM claimius.reconcile_if_pending(p_user_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    RETURN QUERY
        SELECT
            claimius.user_object.object_id,
            best.user_claim_id,
            best.claim_id,
            COALESCE(best.claim_name, 'direct'),
            claimius.user_object.sa_access,
            claimius.user_object.scope,
            oi.sa_owner_id,
            oi.sa_location_id,
            oi.sa_owner_root_id,
            oi.sa_name,
            oi.sa_description,
            oi.sa_link,
            (claimius.user_object.direct_grant AND best.user_claim_id IS NULL)
        FROM claimius.user_object
                 LEFT JOIN LATERAL claimius._best_grant(claimius.user_object.grants, p_required_access) best ON TRUE
                 LEFT JOIN claimius.object_info oi
                           ON oi.object_type = claimius.user_object.object_type
                          AND oi.object_id = claimius.user_object.object_id
        WHERE claimius.user_object.user_id = p_user_id
          AND claimius.user_object.object_type = p_object_type
          AND claimius.user_object.object_id > coalesce(p_after, '00000000-0000-0000-0000-000000000000'::UUID)
          AND (claimius.user_object.sa_access & p_required_access) >= p_required_access
          AND (best.user_claim_id IS NOT NULL OR claimius.user_object.direct_grant)
        ORDER BY claimius.user_object.object_id
        LIMIT p_limit;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_objects(p_user_id uuid, p_object_type text, p_required_access integer, p_after uuid, p_limit integer) IS 'Object ids and metadata for objects whose mask covers p_required_access, in object_id order after p_after, at most p_limit rows. user_claim_id is the actor token from the strongest surviving claim grant; null when only direct_grant applies. claim_id and claim_name describe the claim that contributed the strongest grant. sa_root_id is derived from the owning organization root. The anonymous user, anonymous_user_id(), lists like any user; a grant whose options.samk names a code counts only while the request presents it in claimius.samk.';

DROP FUNCTION IF EXISTS claimius.get_organizations(UUID, UUID, INTEGER);
DROP FUNCTION IF EXISTS claimius.get_organizations(UUID, INTEGER);

CREATE OR REPLACE FUNCTION claimius.get_organizations(
    p_user_id          UUID,
    p_required_access  INTEGER DEFAULT 0,
    p_after            UUID DEFAULT NULL,
    p_limit            INTEGER DEFAULT NULL
) RETURNS SETOF claimius.organization AS $$
DECLARE
    v_after UUID := p_after;
    v_left  INTEGER := p_limit;
    v_ids   UUID[];
    v_n     INTEGER;
BEGIN
    IF p_limit IS NULL THEN
        RETURN QUERY
            SELECT o.*
            FROM claimius.get_objects(p_user_id, 'claimius.organization', p_required_access, p_after, NULL) g
                JOIN claimius.organization o ON o.id = g.object_id
            WHERE o.sa_deleted_at IS NULL
            ORDER BY o.id;
        RETURN;
    END IF;

    LOOP
        SELECT array_agg(g.object_id ORDER BY g.object_id) INTO v_ids
        FROM claimius.get_objects(p_user_id, 'claimius.organization', p_required_access, v_after, p_limit) g;
        EXIT WHEN v_ids IS NULL;

        RETURN QUERY
            SELECT o.*
            FROM claimius.organization o
            WHERE o.id = ANY(v_ids)
              AND o.sa_deleted_at IS NULL
            ORDER BY o.id
            LIMIT v_left;
        GET DIAGNOSTICS v_n = ROW_COUNT;
        v_left := v_left - v_n;
        EXIT WHEN v_left <= 0 OR cardinality(v_ids) < p_limit;
        v_after := v_ids[cardinality(v_ids)];
    END LOOP;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_organizations(p_user_id uuid, p_required_access integer, p_after uuid, p_limit integer) IS 'Organizations whose effective mask covers p_required_access, in id order after p_after, at most p_limit of them: the reader''s range from get_objects, which settles once, each row kept when live and before the page is cut.';

GRANT EXECUTE ON FUNCTION claimius.get_organizations(p_user_id uuid, p_required_access integer, p_after uuid, p_limit integer)
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius.get_locations(UUID, UUID, INTEGER);

CREATE OR REPLACE FUNCTION claimius.get_locations(
    p_user_id          UUID,
    p_required_access  INTEGER DEFAULT 0,
    p_after            UUID DEFAULT NULL,
    p_limit            INTEGER DEFAULT NULL
) RETURNS SETOF claimius.location AS $$
DECLARE
    v_after UUID := p_after;
    v_left  INTEGER := p_limit;
    v_ids   UUID[];
    v_n     INTEGER;
BEGIN
    IF p_limit IS NULL THEN
        RETURN QUERY
            SELECT l.*
            FROM claimius.get_objects(p_user_id, 'claimius.location', p_required_access, p_after, NULL) g
                JOIN claimius.location l ON l.id = g.object_id
            WHERE l.sa_deleted_at IS NULL
            ORDER BY l.id;
        RETURN;
    END IF;

    LOOP
        SELECT array_agg(g.object_id ORDER BY g.object_id) INTO v_ids
        FROM claimius.get_objects(p_user_id, 'claimius.location', p_required_access, v_after, p_limit) g;
        EXIT WHEN v_ids IS NULL;

        RETURN QUERY
            SELECT l.*
            FROM claimius.location l
            WHERE l.id = ANY(v_ids)
              AND l.sa_deleted_at IS NULL
            ORDER BY l.id
            LIMIT v_left;
        GET DIAGNOSTICS v_n = ROW_COUNT;
        v_left := v_left - v_n;
        EXIT WHEN v_left <= 0 OR cardinality(v_ids) < p_limit;
        v_after := v_ids[cardinality(v_ids)];
    END LOOP;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_locations(p_user_id uuid, p_required_access integer, p_after uuid, p_limit integer) IS 'Locations whose effective mask covers p_required_access, in id order after p_after, at most p_limit of them: the reader''s range from get_objects, which settles once, each row kept when live and before the page is cut.';

GRANT EXECUTE ON FUNCTION claimius.get_locations(p_user_id uuid, p_required_access integer, p_after uuid, p_limit integer)
    TO claimius_disciple_client, claimius_reader;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'access_user' AND n.nspname = 'claimius') THEN
        CREATE TYPE claimius.access_user AS (
            target_user_id  UUID,
            access          INTEGER,
            user_claim_id   UUID,
            claim_id        UUID,
            owner_id        UUID,
            root_id         UUID,
            location_id     UUID,
            direct_grant    BOOLEAN,
            claim_name      TEXT
        );
    ELSE
        BEGIN
            ALTER TYPE claimius.access_user ADD ATTRIBUTE claim_name TEXT;
        EXCEPTION
            WHEN duplicate_column THEN NULL;
        END;
    END IF;
END $$;

COMMENT ON TYPE claimius.access_user IS
    'Resolved access of one actor on one target samna_user. access is the OR of three branches: self (0x2F owner|write|read|execute|member), member co-visibility via user_users (0x24 member|read), and direct claim_object on claimius.samna_user (raw sa_access of the strongest surviving grant). claim_name is always populated: self for the self branch, member for the co-visibility branch, the granting claim name for the direct branch. user_claim_id, claim_id, owner_id, root_id, location_id are populated only when the direct branch contributes; otherwise NULL.';

DROP FUNCTION IF EXISTS claimius.get_user_access(UUID, UUID, UUID, INTEGER);

DROP FUNCTION IF EXISTS claimius.get_user_access(UUID, UUID, INTEGER);
CREATE OR REPLACE FUNCTION claimius.get_user_access(
    p_actor_id         UUID,
    p_target           TEXT,
    p_required_access  INTEGER DEFAULT 0
) RETURNS SETOF claimius.access_user AS $$
DECLARE
    v_target_user_id UUID;
    v_uuid           UUID;
BEGIN
    PERFORM claimius.reconcile_if_pending(p_actor_id);

    IF NOT claimius.check_user_active(p_actor_id) THEN
        RETURN;
    END IF;

    PERFORM claimius._settle_directory(p_actor_id);

    IF p_target ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        v_uuid := p_target::UUID;
    END IF;

    SELECT r.user_id INTO v_target_user_id
    FROM (
        SELECT su.user_id, 0 AS rank FROM claimius.samna_user su
        WHERE su.external_id = p_target AND su.sa_deleted_at IS NULL AND su.status = 'active'
        UNION ALL
        SELECT su.user_id, 1 FROM claimius.samna_user su
        WHERE su.user_id = v_uuid AND su.sa_deleted_at IS NULL AND su.status = 'active'
        UNION ALL
        SELECT su.user_id, 2 FROM claimius.samna_user su
        WHERE su.id = v_uuid AND su.sa_deleted_at IS NULL AND su.status = 'active'
    ) r
    ORDER BY r.rank
    LIMIT 1;

    IF v_target_user_id IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
        WITH branches AS (
            SELECT
                47::INTEGER       AS access,
                NULL::UUID        AS user_claim_id,
                NULL::UUID        AS claim_id,
                'self'::TEXT      AS claim_name,
                NULL::UUID        AS owner_id,
                NULL::UUID        AS root_id,
                NULL::UUID        AS location_id,
                FALSE             AS direct_grant
            WHERE p_actor_id = v_target_user_id

            UNION ALL

            SELECT
                36::INTEGER,
                NULL::UUID,
                NULL::UUID,
                'member'::TEXT,
                NULL::UUID,
                NULL::UUID,
                NULL::UUID,
                FALSE
            FROM (
                SELECT coalesce((
                           SELECT uu.sharing_object_count FROM claimius.user_users uu
                           WHERE uu.id = claimius.composite_id(p_actor_id::TEXT, v_target_user_id::TEXT)), 0)
                     + coalesce((
                           SELECT sum(m.a_now * m.t_now - (m.a_now - m.a_shift) * (m.t_now - m.t_shift))
                           FROM (
                               SELECT coalesce(sum(d.delta) FILTER (WHERE d.user_id = p_actor_id), 0) AS a_shift,
                                      coalesce(sum(d.delta) FILTER (WHERE d.user_id = v_target_user_id), 0) AS t_shift,
                                      EXISTS (SELECT 1 FROM claimius.user_object uo
                                              WHERE uo.user_id = p_actor_id
                                                AND uo.object_type = d.object_type AND uo.object_id = d.object_id)::INTEGER AS a_now,
                                      EXISTS (SELECT 1 FROM claimius.user_object uo
                                              WHERE uo.user_id = v_target_user_id
                                                AND uo.object_type = d.object_type AND uo.object_id = d.object_id)::INTEGER AS t_now
                               FROM claimius.user_users_diff d
                               WHERE d.user_id IN (p_actor_id, v_target_user_id)
                               GROUP BY d.object_type, d.object_id
                           ) m), 0) AS n
            ) shared
            WHERE shared.n > 0
              AND p_actor_id <> v_target_user_id

            UNION ALL

            SELECT g.access, g.user_claim_id, g.claim_id, g.claim_name, g.owner_id, g.root_id, NULL::UUID, FALSE
            FROM claimius._user_claim_grants(p_actor_id, v_target_user_id) g
        ),
        merged AS (
            SELECT
                v_target_user_id AS target_user_id,
                COALESCE(bit_or(access), 0) AS access,
                (array_agg(user_claim_id) FILTER (WHERE user_claim_id IS NOT NULL))[1] AS user_claim_id,
                (array_agg(claim_id)      FILTER (WHERE claim_id      IS NOT NULL))[1] AS claim_id,
                COALESCE(
                    (array_agg(claim_name) FILTER (WHERE claim_name IS NOT NULL AND claim_name NOT IN ('self', 'member')))[1],
                    (array_agg(claim_name) FILTER (WHERE claim_name IS NOT NULL))[1]
                ) AS claim_name,
                (array_agg(owner_id)      FILTER (WHERE owner_id      IS NOT NULL))[1] AS owner_id,
                (array_agg(root_id)       FILTER (WHERE root_id       IS NOT NULL))[1] AS root_id,
                (array_agg(location_id)   FILTER (WHERE location_id   IS NOT NULL))[1] AS location_id,
                bool_or(direct_grant) AS direct_grant
            FROM branches
        )
        SELECT
            target_user_id,
            access,
            user_claim_id,
            claim_id,
            owner_id,
            root_id,
            location_id,
            COALESCE(direct_grant, FALSE),
            claim_name
        FROM merged
        WHERE access > 0
          AND (access & p_required_access) = p_required_access;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_user_access(UUID, TEXT, INTEGER) IS
    'Resolved actor access on one target samna_user. OR of self, member co-visibility, and direct claim branches. Empty result means the required mask is not covered.';

DROP FUNCTION IF EXISTS claimius.get_users(UUID, UUID, INTEGER);

CREATE OR REPLACE FUNCTION claimius.get_users(
    p_user_id          UUID,
    p_required_access  INTEGER DEFAULT 0
) RETURNS SETOF claimius.samna_user AS $$
BEGIN
    PERFORM claimius.reconcile_if_pending(p_user_id);
    PERFORM claimius._settle_directory(p_user_id);
    PERFORM claimius._settle_user_users_diff(p_user_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    RETURN QUERY
        WITH branches AS (
            SELECT p_user_id AS target_user_id, 47::INTEGER AS access
            WHERE p_user_id IS NOT NULL

            UNION ALL

            SELECT uu.target_user_id, 36::INTEGER
            FROM claimius._user_users_for_viewer(p_user_id) uu

            UNION ALL

            SELECT g.target_user_id, g.access
            FROM claimius._user_claim_grants(p_user_id, NULL) g
        ),
        resolved AS (
            SELECT target_user_id, bit_or(access) AS access
            FROM branches
            GROUP BY target_user_id
            HAVING (bit_or(access) & p_required_access) = p_required_access
        )
        SELECT u.*
        FROM claimius.samna_user u
        JOIN resolved r ON r.target_user_id = u.user_id
        WHERE u.sa_deleted_at IS NULL
          AND u.status        = 'active';
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_users(UUID, INTEGER) IS
    'Users the calling user can see in this app whose resolved access covers p_required_access. Resolution merges self (0x2F), member co-visibility via user_users (0x24), and direct claim_object on claimius.samna_user.';

GRANT EXECUTE ON FUNCTION claimius.get_access(UUID, UUID, TEXT, INTEGER)
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

GRANT EXECUTE ON FUNCTION claimius.get_direct_access(UUID, UUID, TEXT, INTEGER, BOOLEAN, BOOLEAN)
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

GRANT EXECUTE ON FUNCTION claimius.get_objects(UUID, TEXT, INTEGER, UUID, INTEGER)
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

GRANT EXECUTE ON FUNCTION claimius.get_user_access(UUID, TEXT, INTEGER)
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

GRANT EXECUTE ON FUNCTION claimius.get_users(UUID, INTEGER)
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

DROP FUNCTION IF EXISTS claimius.resolve_access(UUID, UUID, TEXT, INTEGER);
DROP FUNCTION IF EXISTS claimius.resolve_access(UUID, TEXT, TEXT, INTEGER);
CREATE OR REPLACE FUNCTION claimius.resolve_access(
    p_user_id     UUID,
    p_object_id   TEXT,
    p_object_type TEXT,
    p_required    INTEGER
) RETURNS TABLE (
                    user_object_id UUID,
                    user_claim_id  UUID,
                    claim_id       UUID,
                    claim_name     TEXT,
                    sa_access      INTEGER,
                    scope          JSONB,
                    sa_owner_id    UUID,
                    sa_root_id     UUID,
                    sa_location_id UUID,
                    direct_grant   BOOLEAN,
                    level          INTEGER
                ) AS $$
BEGIN
    IF p_object_type <> 'claimius.samna_user'
        AND p_object_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RETURN;
    END IF;

    IF p_object_type = 'claimius.audit' THEN
        RETURN QUERY
            SELECT a.id, NULL::UUID, NULL::UUID, 'audit'::TEXT,
                   p_required, NULL::JSONB, a.sa_owner_id,
                   (SELECT o.sa_root_id FROM claimius.organization o WHERE o.id = a.sa_owner_id),
                   NULL::UUID, TRUE, 0
            FROM claimius.audit a
            WHERE a.id = p_object_id::UUID
              AND a.sa_owner_id IN (
                  SELECT g.object_id
                  FROM claimius.get_objects(p_user_id, 'claimius.organization', p_required) g
              );
        RETURN;
    ELSIF p_object_type = 'claimius.user_relation' THEN
        RETURN QUERY
            SELECT r.id, NULL::UUID, NULL::UUID, 'user_relation'::TEXT,
                   p_required, NULL::JSONB, p_user_id, p_user_id, NULL::UUID, TRUE, 0
            FROM claimius.user_relation r
            WHERE r.id = p_object_id::UUID
              AND r.user_id = p_user_id
              AND r.sa_deleted_at IS NULL;
        RETURN;
    ELSIF p_object_type = 'claimius.samna_user' THEN
        RETURN QUERY
            SELECT u.target_user_id, u.user_claim_id, u.claim_id, u.claim_name, u.access,
                   NULL::JSONB, COALESCE(u.owner_id, p_user_id), COALESCE(u.root_id, p_user_id),
                   u.location_id, u.direct_grant, 0
            FROM claimius.get_user_access(p_user_id, p_object_id, p_required) u;
        RETURN;
    END IF;

    RETURN QUERY
        SELECT * FROM claimius.get_access(p_user_id, p_object_id::UUID, p_object_type, p_required);
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.resolve_access(UUID, TEXT, TEXT, INTEGER) IS 'The access verdict on one object of any type: audit, relation and samna_user rows through their own lookups, every other type through get_access, which settles and reads the pair in one pass and walks the ancestors only when the settle was skipped on a lock. No row for a malformed id, so a batch never aborts on one.';

GRANT EXECUTE ON FUNCTION claimius.resolve_access(UUID, TEXT, TEXT, INTEGER)
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

DROP FUNCTION IF EXISTS claimius.mutation_access(UUID, UUID, TEXT, INTEGER);
DROP FUNCTION IF EXISTS claimius.mutation_access(UUID, TEXT, TEXT, INTEGER);
CREATE OR REPLACE FUNCTION claimius.mutation_access(
    p_user_id     UUID,
    p_object_id   TEXT,
    p_object_type TEXT,
    p_required    INTEGER
) RETURNS TABLE (
                    user_object_id UUID,
                    user_claim_id  UUID,
                    claim_id       UUID,
                    claim_name     TEXT,
                    sa_access      INTEGER,
                    scope          JSONB,
                    sa_owner_id    UUID,
                    sa_root_id     UUID,
                    sa_location_id UUID,
                    direct_grant   BOOLEAN,
                    level          INTEGER
                ) AS $$
DECLARE
    v_uuid     UUID;
    v_exists   BOOLEAN;
    v_has_soft BOOLEAN;
BEGIN
    IF p_object_type <> 'claimius.samna_user' AND (
        p_object_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        OR (p_object_type NOT IN ('claimius.audit', 'claimius.user_relation')
            AND NOT EXISTS (SELECT 1 FROM claimius.table_info ti WHERE ti.object_type = p_object_type))
    ) THEN
        RAISE EXCEPTION 'not found' USING ERRCODE = 'P0404';
    END IF;

    IF p_object_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        v_uuid := p_object_id::UUID;
    END IF;

    RETURN QUERY
        SELECT * FROM claimius.resolve_access(p_user_id, p_object_id, p_object_type, p_required);
    IF FOUND THEN
        RETURN;
    END IF;

    IF p_object_type = 'claimius.samna_user' THEN
        IF EXISTS (
            SELECT 1 FROM claimius.samna_user su
            WHERE su.sa_deleted_at IS NULL
              AND (su.external_id = p_object_id OR su.user_id = v_uuid OR su.id = v_uuid)
        ) THEN
            RAISE EXCEPTION 'no access' USING ERRCODE = 'P0403';
        ELSE
            RAISE EXCEPTION 'not found' USING ERRCODE = 'P0404';
        END IF;
    END IF;

    SELECT has_sa_deleted_at INTO v_has_soft
    FROM claimius.table_info
    WHERE object_type = p_object_type;

    IF v_has_soft IS NULL THEN
        v_exists := FALSE;
    ELSIF v_has_soft THEN
        EXECUTE format(
            'SELECT EXISTS (SELECT 1 FROM %I.%I WHERE id = $1 AND sa_deleted_at IS NULL)',
            split_part(p_object_type, '.', 1), split_part(p_object_type, '.', 2)
        ) USING v_uuid INTO v_exists;
    ELSE
        EXECUTE format(
            'SELECT EXISTS (SELECT 1 FROM %I.%I WHERE id = $1)',
            split_part(p_object_type, '.', 1), split_part(p_object_type, '.', 2)
        ) USING v_uuid INTO v_exists;
    END IF;

    IF v_exists THEN
        RAISE EXCEPTION 'no access' USING ERRCODE = 'P0403';
    ELSE
        RAISE EXCEPTION 'not found' USING ERRCODE = 'P0404';
    END IF;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.mutation_access(UUID, TEXT, TEXT, INTEGER) IS 'Single object access gate. Resolves through resolve_access, one point settle and one read of the pair, and on a miss answers from one existence probe: SQLSTATE P0403 when the object exists but the caller lacks the required access, P0404 when the object is absent or soft deleted, the id is malformed or the type is not registered. Only when the settle was skipped on a lock does get_access walk the ancestors. SQL embodiment of the Go MutationAccess resolution in one round trip. VOLATILE: it settles through _settle_pair.';

GRANT EXECUTE ON FUNCTION claimius.mutation_access(UUID, TEXT, TEXT, INTEGER)
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

DROP FUNCTION IF EXISTS claimius.require_access(UUID, UUID, TEXT, INTEGER);

DROP FUNCTION IF EXISTS claimius.get_claims(UUID, UUID, INTEGER);

CREATE OR REPLACE FUNCTION claimius.get_claims(
    p_user_id          UUID,
    p_required_access  INTEGER DEFAULT 0
) RETURNS SETOF claimius.claim AS $$
BEGIN
    PERFORM claimius.reconcile_if_pending(p_user_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    RETURN QUERY
        SELECT c.*
        FROM claimius.claim c
        WHERE c.sa_deleted_at IS NULL
          AND EXISTS (
              SELECT 1 FROM claimius.user_claim uc
              WHERE uc.claim_id = c.id
                AND uc.user_id = p_user_id
                AND uc.sa_deleted_at IS NULL
                AND (uc.starts_at IS NULL OR uc.starts_at <= now())
                AND (uc.ends_at IS NULL OR uc.ends_at > now())
                AND (c.sa_access & p_required_access) = p_required_access
          )
        ORDER BY claimius._popcount(c.sa_access) DESC;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_claims(UUID, INTEGER) IS 'The claims the user holds through a live user_claim, whose mask covers the required access. The claims the user can see or manage, held or reached through a cascade, are get_objects of type claimius.claim.';

GRANT EXECUTE ON FUNCTION claimius.get_claims(UUID, INTEGER)
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.get_claims(
    p_user_id       UUID,
    p_object_id     UUID,
    p_object_type   TEXT
) RETURNS SETOF claimius.claim AS $$
BEGIN
    PERFORM claimius.reconcile_if_pending(p_user_id, p_object_type, p_object_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    RETURN QUERY
        SELECT c.*
        FROM claimius.claim c
        WHERE c.sa_deleted_at IS NULL
          AND c.id IN (
              SELECT (g ->> 'claim_id')::UUID
              FROM claimius.user_object uo
                       CROSS JOIN LATERAL jsonb_array_elements(uo.grants) g
              WHERE uo.user_id = p_user_id
                AND uo.object_id = p_object_id
                AND uo.object_type = p_object_type
                AND (g ->> 'user_claim_id') IS NOT NULL
                AND ((g ->> 'starts_at') IS NULL OR (g ->> 'starts_at')::TIMESTAMPTZ <= now())
                AND ((g ->> 'ends_at') IS NULL OR (g ->> 'ends_at')::TIMESTAMPTZ > now())
          )
        ORDER BY claimius._popcount(c.sa_access) DESC;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_claims(UUID, UUID, TEXT) IS 'All claims the user holds against one object.';

GRANT EXECUTE ON FUNCTION claimius.get_claims(UUID, UUID, TEXT)
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius.get_scope_access(UUID, JSONPATH, INTEGER);
CREATE OR REPLACE FUNCTION claimius.get_scope_access(
    p_user_id          UUID,
    p_path             JSONPATH,
    p_required_access  INTEGER DEFAULT 0
) RETURNS TABLE (
                    user_claim_id   UUID,
                    claim_id        UUID,
                    claim_name      TEXT,
                    sa_access       INTEGER,
                    sa_owner_id     UUID,
                    sa_root_id      UUID,
                    object_row_id   UUID,
                    object_scope    JSONB,
                    object_access   INTEGER,
                    object_inherits BOOLEAN,
                    level           INTEGER
                ) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp AS $$
    WITH bound AS (
        SELECT uc.id AS held_id,
               c.id AS held_claim_id,
               c.name AS held_claim_name,
               claimius._effective_access(c.sa_access, co.sa_access) AS e,
               co.sa_owner_id AS binding_owner_id,
               co.sa_root_id AS binding_root_id,
               co.id AS binding_id,
               co.scope AS binding_scope,
               co.sa_access AS binding_access,
               co.inherits AS binding_inherits,
               c.level AS lvl
        FROM claimius.user_claim uc
                 JOIN claimius.claim c ON c.id = uc.claim_id
                 JOIN claimius.claim_object co
                      ON co.claim_id = uc.claim_id
        WHERE uc.user_id = p_user_id
          AND uc.sa_deleted_at IS NULL
          AND c.sa_deleted_at IS NULL
          AND co.sa_deleted_at IS NULL
          AND (uc.starts_at IS NULL OR uc.starts_at <= now())
          AND (uc.ends_at  IS NULL OR uc.ends_at  >  now())
          AND co.object_id IS NULL
          AND jsonb_path_exists(co.scope, p_path)
        UNION ALL
        SELECT uc.id,
               c.id,
               c.name,
               CASE WHEN c.level > cb.level THEN claimius._effective_access(c.sa_access, link.sa_access)
                    WHEN cb.level > c.level THEN claimius._effective_access(cb.sa_access, co.sa_access)
                    ELSE (claimius._effective_access(c.sa_access, link.sa_access)
                            & claimius._effective_access(cb.sa_access, co.sa_access) & ~16)
                         | ((claimius._effective_access(c.sa_access, link.sa_access)
                            | claimius._effective_access(cb.sa_access, co.sa_access)) & 16) END,
               co.sa_owner_id,
               co.sa_root_id,
               co.id,
               co.scope,
               co.sa_access,
               co.inherits,
               greatest(c.level, cb.level)
        FROM claimius.user_claim uc
                 JOIN claimius.claim c ON c.id = uc.claim_id
                 JOIN claimius.claim_object link
                      ON link.claim_id = c.id
                     AND link.object_type = 'claimius.claim'
                     AND link.inherits
                     AND link.sa_deleted_at IS NULL
                 JOIN claimius.claim cb ON cb.id = link.object_id AND cb.inherits AND cb.sa_deleted_at IS NULL
                 JOIN claimius.claim_object co ON co.claim_id = cb.id
        WHERE uc.user_id = p_user_id
          AND uc.sa_deleted_at IS NULL
          AND c.sa_deleted_at IS NULL
          AND co.sa_deleted_at IS NULL
          AND (uc.starts_at IS NULL OR uc.starts_at <= now())
          AND (uc.ends_at  IS NULL OR uc.ends_at  >  now())
          AND co.object_id IS NULL
          AND jsonb_path_exists(co.scope, p_path)
    ),
    settled AS (
        SELECT b.*, claimius._close_access(b.e & 15 & ~coalesce((
                   SELECT bit_or(x.e & 15)
                   FROM bound x
                   WHERE (x.e & 16) <> 0
                     AND x.lvl >= b.lvl
               ), 0)) AS access
        FROM bound b
        WHERE (b.e & 16) = 0
    )
    SELECT s.held_id, s.held_claim_id, s.held_claim_name, s.access, s.binding_owner_id, s.binding_root_id,
           s.binding_id, s.binding_scope, s.binding_access, s.binding_inherits, s.lvl
    FROM settled s
    WHERE s.access <> 0
      AND (s.access & p_required_access) = p_required_access
    ORDER BY s.held_claim_id, s.binding_id
$$;

COMMENT ON FUNCTION claimius.get_scope_access(UUID, JSONPATH, INTEGER) IS 'Object-less bindings of the user''s live grants whose scope matches a jsonpath, one row per binding, each mask the claim mask narrowed by the binding mask, less the bits of the deny bindings matching the same path whose level is not lower than the claim''s, closed under implication.';

GRANT EXECUTE ON FUNCTION claimius.get_scope_access(UUID, JSONPATH, INTEGER)
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.get_access(
    p_user_id          UUID,
    p_scope_key        TEXT,
    p_required_access  INTEGER DEFAULT 0
) RETURNS TABLE (
                    user_claim_id   UUID,
                    claim_id        UUID,
                    sa_access       INTEGER,
                    scope           JSONB
                ) AS $$
BEGIN
    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    RETURN QUERY
        SELECT s.user_claim_id, s.claim_id, s.sa_access, s.object_scope
        FROM claimius.get_scope_access(p_user_id, ('$.' || to_jsonb(p_scope_key)::TEXT)::JSONPATH, p_required_access) s
        ORDER BY claimius._popcount(s.sa_access) DESC, s.claim_id
        LIMIT 1;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_access(UUID, TEXT, INTEGER) IS 'Strongest active object-less binding whose scope contains p_scope_key and whose mask covers p_required_access. A NULL binding mask inherits the claim mask, and a deny binding carrying the key subtracts its bits.';

GRANT EXECUTE ON FUNCTION claimius.get_access(UUID, TEXT, INTEGER)
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius.get_audit(UUID, UUID, INTEGER, INTEGER, INTEGER);
DROP FUNCTION IF EXISTS claimius.get_audit(UUID, INTEGER, INTEGER, INTEGER);

CREATE OR REPLACE FUNCTION claimius.get_audit(
    p_user_id          UUID,
    p_required_access  INTEGER DEFAULT 0,
    p_limit            INTEGER DEFAULT 100,
    p_offset           INTEGER DEFAULT 0,
    p_ids              UUID[] DEFAULT NULL
) RETURNS SETOF claimius.audit AS $$
BEGIN
    PERFORM claimius.reconcile_if_pending(p_user_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    RETURN QUERY
        SELECT a.*
        FROM claimius.audit a
        WHERE (p_ids IS NULL OR a.id = ANY(p_ids))
          AND a.sa_owner_id IN (
            SELECT g.object_id FROM claimius.get_objects(p_user_id, 'claimius.organization', p_required_access) g
        )
        ORDER BY a.sa_created_at DESC
        LIMIT p_limit OFFSET p_offset;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_audit(p_user_id uuid, p_required_access integer, p_limit integer, p_offset integer, p_ids uuid[]) IS 'Audit rows owned by an organization the user reaches with p_required_access, newest first, after p_offset, at most p_limit. With p_ids only the rows named there, so one row by id is get_audit(user, required, p_ids => ARRAY[id]).';

GRANT EXECUTE ON FUNCTION claimius.get_audit(p_user_id uuid, p_required_access integer, p_limit integer, p_offset integer, p_ids uuid[])
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius.get_secrets(UUID, UUID, INTEGER);
DROP FUNCTION IF EXISTS claimius.get_secrets(UUID, INTEGER);

CREATE OR REPLACE FUNCTION claimius.get_secrets(
    p_user_id          UUID,
    p_required_access  INTEGER DEFAULT 0,
    p_after            UUID DEFAULT NULL,
    p_limit            INTEGER DEFAULT NULL
) RETURNS SETOF claimius.samna_secret AS $$
BEGIN
    PERFORM claimius.reconcile_if_pending(p_user_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    RETURN QUERY
        SELECT s.*
        FROM claimius.get_objects(p_user_id, 'claimius.samna_secret', p_required_access, p_after, p_limit) g
            JOIN claimius.samna_secret s ON s.id = g.object_id
        WHERE s.sa_deleted_at IS NULL
        ORDER BY s.id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_secrets(p_user_id uuid, p_required_access integer, p_after uuid, p_limit integer) IS 'Secrets whose effective mask covers p_required_access, one get_objects page in id order.';

GRANT EXECUTE ON FUNCTION claimius.get_secrets(p_user_id uuid, p_required_access integer, p_after uuid, p_limit integer)
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.get_secret_value(
    p_user_id    UUID,
    p_secret_id  UUID
) RETURNS TEXT AS $$
DECLARE
    v_value TEXT;
BEGIN
    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN NULL;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM claimius.get_access(p_user_id, p_secret_id, 'claimius.samna_secret', 4)) THEN
        RETURN NULL;
    END IF;

    SELECT s.value INTO v_value
    FROM claimius.samna_secret s
    WHERE s.id = p_secret_id
      AND s.sa_deleted_at IS NULL;

    RETURN v_value;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_secret_value(p_user_id uuid, p_secret_id uuid) IS 'The stored value of one secret, still ciphertext under the app seed, when p_user_id reaches it with read through get_access: the claim of its creator that insert_secret bound, or any claim the user holds on it. NULL for an inactive user, a user without read, and a deleted secret. The seed never reaches the database; the service opens the value in process.';

GRANT EXECUTE ON FUNCTION claimius.get_secret_value(p_user_id uuid, p_secret_id uuid)
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.get_object_assets(
    p_user_id      UUID,
    p_object_type  TEXT,
    p_object_id    UUID,
    p_kind         TEXT DEFAULT NULL
) RETURNS SETOF claimius.object_asset AS $$
BEGIN
    PERFORM claimius.reconcile_if_pending(p_user_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    IF p_object_type = 'claimius.samna_user' THEN
        IF p_object_id IS DISTINCT FROM p_user_id AND NOT EXISTS (
            SELECT 1 FROM claimius.get_user_access(p_user_id, p_object_id::TEXT, 4)
        ) THEN
            RETURN;
        END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM claimius.get_access(p_user_id, p_object_id, p_object_type, 4)) THEN
        RETURN;
    END IF;

    RETURN QUERY
        SELECT l.*
        FROM claimius.object_asset l
        WHERE l.object_type = p_object_type
          AND l.object_id = p_object_id
          AND l.sa_deleted_at IS NULL
          AND (p_kind IS NULL OR l.kind = p_kind)
        ORDER BY l."index", l.sa_created_at;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_object_assets(UUID, TEXT, UUID, TEXT) IS 'Live object_asset links on one object that the reader may read, of one kind when p_kind is given, ordered by index then sa_created_at. A samna_user is readable by the user itself and by a reader get_user_access resolves with READ, the branches get_users decides by; any other object needs READ through get_access.';

GRANT EXECUTE ON FUNCTION claimius.get_object_assets(UUID, TEXT, UUID, TEXT)
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

DROP FUNCTION IF EXISTS claimius.get_app_cost(UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT);

CREATE OR REPLACE FUNCTION claimius.get_app_cost(
    p_user_id       UUID,
    p_module        TEXT DEFAULT NULL,
    p_from          TIMESTAMPTZ DEFAULT NULL,
    p_to            TIMESTAMPTZ DEFAULT NULL,
    p_granularity   TEXT DEFAULT 'hour',
    p_status        TEXT DEFAULT NULL,
    p_subject_type  TEXT DEFAULT NULL,
    p_subject_id    UUID DEFAULT NULL
) RETURNS TABLE (
    module        TEXT,
    kind          TEXT,
    schema_id     TEXT,
    group_key     JSONB,
    period_start  TIMESTAMPTZ,
    unit          TEXT,
    currency      TEXT,
    quantity      NUMERIC,
    amount        NUMERIC,
    hours         NUMERIC,
    rows          BIGINT
) AS $$
DECLARE
    v_step INTERVAL;
BEGIN
    v_step := CASE p_granularity WHEN 'hour' THEN interval '1 hour' WHEN 'day' THEN interval '1 day' WHEN 'month' THEN interval '1 month' END;
    IF v_step IS NULL THEN
        RAISE EXCEPTION 'get_app_cost: granularity must be hour, day or month, got %', p_granularity USING ERRCODE = '22023';
    END IF;

    PERFORM claimius.reconcile_if_pending(p_user_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    RETURN QUERY
        WITH readable AS (
            SELECT o.sa_owner_id
            FROM (SELECT DISTINCT c.sa_owner_id FROM claimius.app_cost c WHERE c.sa_deleted_at IS NULL) o
            WHERE EXISTS (SELECT 1 FROM claimius.get_access(p_user_id, o.sa_owner_id, 'claimius.organization', 4))
        ), live AS (
            SELECT c.module, c.kind, c.period_start, c.period_end, c.sa_updated_at, c.unit, c.currency, c.quantity, c.amount,
                   c.schema ->> '$id' AS schema_id,
                   coalesce(c.schema -> 'x-samna' -> 'accumulate' ->> 'method', 'sum') AS method,
                   (SELECT jsonb_object_agg(g.path, c.detail #> string_to_array(g.path, '.'))
                    FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(c.schema -> 'x-samna' -> 'accumulate' -> 'group') = 'array'
                                                        THEN c.schema -> 'x-samna' -> 'accumulate' -> 'group' ELSE '[]'::jsonb END) AS g(path)) AS group_key,
                   c.kind IN ('fee', 'credit') OR c.period_end = c.period_start
                       OR c.schema -> 'x-samna' -> 'accumulate' ->> 'proration' = 'start' AS anchored
            FROM claimius.app_cost c
            WHERE c.sa_deleted_at IS NULL
              AND c.sa_owner_id IN (SELECT r.sa_owner_id FROM readable r)
              AND (p_module IS NULL OR c.module = p_module)
              AND (p_status IS NULL OR c.status = p_status)
              AND (p_subject_type IS NULL OR c.detail -> 'subject' ->> 'type' = p_subject_type)
              AND (p_subject_id IS NULL OR lower(c.detail -> 'subject' ->> 'id') = p_subject_id::TEXT)
              AND (p_from IS NULL OR c.period_end > p_from OR c.period_start >= p_from)
              AND (p_to IS NULL OR c.period_start < p_to)
              AND NOT EXISTS (SELECT 1 FROM claimius.app_cost s WHERE s.supersedes_id = c.id AND s.sa_deleted_at IS NULL)
        ), spread AS (
            SELECT l.module, l.kind, l.schema_id, l.group_key, l.method, l.period_start, l.sa_updated_at,
                   b.bucket AT TIME ZONE 'UTC' AS bucket, l.unit, l.currency,
                   l.quantity * f.fraction AS quantity, l.amount * f.fraction AS amount, f.fraction, f.hours
            FROM live l
            CROSS JOIN LATERAL generate_series(
                date_trunc(p_granularity, l.period_start AT TIME ZONE 'UTC'),
                date_trunc(p_granularity, (CASE WHEN l.anchored THEN l.period_start ELSE l.period_end - interval '1 microsecond' END) AT TIME ZONE 'UTC'),
                v_step) AS b(bucket)
            CROSS JOIN LATERAL (
                SELECT CASE WHEN l.anchored
                            THEN CASE WHEN (p_from IS NULL OR l.period_start >= p_from) AND (p_to IS NULL OR l.period_start < p_to) THEN 1 ELSE 0 END
                            ELSE extract(epoch FROM least(l.period_end, (b.bucket + v_step) AT TIME ZONE 'UTC', p_to) - greatest(l.period_start, b.bucket AT TIME ZONE 'UTC', p_from))
                                 / extract(epoch FROM l.period_end - l.period_start) END AS fraction,
                       CASE WHEN l.anchored
                            THEN extract(epoch FROM l.period_end - l.period_start) / 3600
                            ELSE extract(epoch FROM least(l.period_end, (b.bucket + v_step) AT TIME ZONE 'UTC', p_to) - greatest(l.period_start, b.bucket AT TIME ZONE 'UTC', p_from)) / 3600 END AS hours
            ) f
        )
        SELECT s.module, s.kind, s.schema_id, s.group_key, s.bucket, s.unit, s.currency,
               CASE s.method
                   WHEN 'max' THEN max(s.quantity)
                   WHEN 'last' THEN (array_agg(s.quantity ORDER BY s.period_start DESC, s.sa_updated_at DESC))[1]
                   WHEN 'count' THEN count(*)::NUMERIC
                   ELSE sum(s.quantity) END,
               CASE s.method
                   WHEN 'max' THEN max(s.amount)
                   WHEN 'last' THEN (array_agg(s.amount ORDER BY s.period_start DESC, s.sa_updated_at DESC))[1]
                   ELSE sum(s.amount) END,
               sum(s.hours), count(*)
        FROM spread s
        WHERE s.fraction > 0
        GROUP BY s.module, s.kind, s.schema_id, s.group_key, s.method, s.bucket, s.unit, s.currency
        ORDER BY 5, 1, 2, 3, 4, 6, 7;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_app_cost(UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, UUID) IS 'The live cost rows of this app accumulated per bucket: one row per module, kind, schema $id, group key, unit and currency per UTC hour, day or month, with the hours of window the bucket folds and the number of rows it accumulated. A fee or a credit, a row whose window is empty and a row whose schema prorates by start fall whole into the bucket of their period_start; every other row is prorated by the overlap of [period_start, period_end) with the bucket and with the window [p_from, p_to). The row''s schema x-samna.accumulate decides the rest: method sum, max, last by period_start or count on quantity, sum, max or last on amount, and group, paths into detail whose values make group_key, null without one. A row some live row names in supersedes_id is left out. p_module, p_status, p_subject_type and p_subject_id, the last two read from detail.subject, narrow the rows. Answers a reader holding READ through get_access on the organization owning the rows, the app''s own organization; a reader without it, and an inactive reader, gets no rows. A granularity other than hour, day or month raises 22023.';

GRANT EXECUTE ON FUNCTION claimius.get_app_cost(UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, UUID)
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

DROP FUNCTION IF EXISTS claimius.get_users(UUID[], UUID[]);

CREATE OR REPLACE FUNCTION claimius.get_users(
    p_user_ids      UUID[],
    p_ids           UUID[],
    p_emails        TEXT[] DEFAULT NULL,
    p_external_ids  TEXT[] DEFAULT NULL
) RETURNS SETOF claimius.samna_user
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp AS $$
    SELECT u.*
    FROM (
        SELECT s.* FROM claimius.samna_user s WHERE s.user_id = ANY(p_user_ids)
        UNION ALL
        SELECT s.* FROM claimius.samna_user s WHERE p_user_ids IS NULL AND s.id = ANY(p_ids)
        UNION ALL
        SELECT s.* FROM claimius.samna_user s
        WHERE p_user_ids IS NULL AND p_ids IS NULL
          AND lower(s.email) = ANY(SELECT lower(e) FROM unnest(p_emails) e)
        UNION ALL
        SELECT s.* FROM claimius.samna_user s
        WHERE p_user_ids IS NULL AND p_ids IS NULL AND p_emails IS NULL AND s.external_id = ANY(p_external_ids)
    ) u
    WHERE (p_ids IS NULL OR u.id = ANY(p_ids))
      AND (p_emails IS NULL OR lower(u.email) = ANY(SELECT lower(e) FROM unnest(p_emails) e))
      AND (p_external_ids IS NULL OR u.external_id = ANY(p_external_ids))
$$;

COMMENT ON FUNCTION claimius.get_users(UUID[], UUID[], TEXT[], TEXT[]) IS 'The samna_user rows named by user_id in p_user_ids, by row id in p_ids, by email in p_emails compared without case, and by external_id in p_external_ids, every given list applying and no list giving no rows, soft deleted and inactive rows included, with no reader and no access filter. For showing who a row names, such as the creator behind a grant, and for resolving an email or an external id to its user; what a reader may see is get_users(user, required).';

DROP FUNCTION IF EXISTS claimius.get_organizations(UUID[], UUID[]);

CREATE OR REPLACE FUNCTION claimius.get_organizations(
    p_ids           UUID[],
    p_owner_ids     UUID[],
    p_external_ids  TEXT[] DEFAULT NULL
) RETURNS SETOF claimius.organization
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp AS $$
    SELECT o.*
    FROM (
        SELECT x.* FROM claimius.organization x WHERE x.id = ANY(p_ids)
        UNION ALL
        SELECT x.* FROM claimius.organization x WHERE p_ids IS NULL AND x.sa_owner_id = ANY(p_owner_ids)
        UNION ALL
        SELECT x.* FROM claimius.organization x
        WHERE p_ids IS NULL AND p_owner_ids IS NULL AND x.external_id = ANY(p_external_ids)
    ) o
    WHERE (p_owner_ids IS NULL OR o.sa_owner_id = ANY(p_owner_ids))
      AND (p_external_ids IS NULL OR o.external_id = ANY(p_external_ids))
$$;

COMMENT ON FUNCTION claimius.get_organizations(UUID[], UUID[], TEXT[]) IS 'The organization rows named by id in p_ids, owned by an organization in p_owner_ids and named by external_id in p_external_ids, every given list applying and no list giving no rows, soft deleted rows included, with no reader and no access filter. A root owns itself, so it comes back for its own id in p_owner_ids. For names, roots and trees a caller shows or walks and for resolving an external id; what a reader may see is get_organizations(user, required).';

DROP FUNCTION IF EXISTS claimius.get_locations(UUID[], UUID[]);

CREATE OR REPLACE FUNCTION claimius.get_locations(
    p_ids           UUID[],
    p_parent_ids    UUID[],
    p_external_ids  TEXT[] DEFAULT NULL
) RETURNS SETOF claimius.location
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp AS $$
    SELECT l.*
    FROM (
        SELECT x.* FROM claimius.location x WHERE x.id = ANY(p_ids)
        UNION ALL
        SELECT x.* FROM claimius.location x WHERE p_ids IS NULL AND x.sa_parent_id = ANY(p_parent_ids)
        UNION ALL
        SELECT x.* FROM claimius.location x
        WHERE p_ids IS NULL AND p_parent_ids IS NULL AND x.external_id = ANY(p_external_ids)
    ) l
    WHERE (p_parent_ids IS NULL OR l.sa_parent_id = ANY(p_parent_ids))
      AND (p_external_ids IS NULL OR l.external_id = ANY(p_external_ids))
$$;

COMMENT ON FUNCTION claimius.get_locations(UUID[], UUID[], TEXT[]) IS 'The location rows named by id in p_ids, whose parent is in p_parent_ids and named by external_id in p_external_ids, every given list applying and no list giving no rows, soft deleted rows included, with no reader and no access filter. A root is its own parent, so it comes back for its own id in p_parent_ids. For names and trees a caller shows or walks and for resolving an external id; what a reader may see is get_locations(user, required).';

CREATE OR REPLACE FUNCTION claimius.get_claims(
    p_ids        UUID[],
    p_owner_ids  UUID[]
) RETURNS SETOF claimius.claim
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp AS $$
    SELECT c.*
    FROM (
        SELECT x.* FROM claimius.claim x WHERE x.id = ANY(p_ids)
        UNION ALL
        SELECT x.* FROM claimius.claim x WHERE p_ids IS NULL AND x.sa_owner_id = ANY(p_owner_ids)
    ) c
    WHERE p_owner_ids IS NULL OR c.sa_owner_id = ANY(p_owner_ids)
$$;

COMMENT ON FUNCTION claimius.get_claims(UUID[], UUID[]) IS 'The claim rows named by id in p_ids and owned by an organization in p_owner_ids, every given list applying, soft deleted rows included, with no reader and no access filter. For the claim behind a grant or a binding; the claims a reader holds are get_claims(user, required).';

CREATE OR REPLACE FUNCTION claimius.get_grants(
    p_ids        UUID[] DEFAULT NULL,
    p_user_ids   UUID[] DEFAULT NULL,
    p_claim_ids  UUID[] DEFAULT NULL,
    p_owner_ids  UUID[] DEFAULT NULL,
    p_clients    BOOLEAN DEFAULT TRUE
) RETURNS SETOF claimius.user_claim
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp AS $$
    SELECT g.*
    FROM (
        SELECT x.* FROM claimius.user_claim x WHERE x.id = ANY(p_ids)
        UNION ALL
        SELECT x.* FROM claimius.user_claim x WHERE p_ids IS NULL AND x.user_id = ANY(p_user_ids)
        UNION ALL
        SELECT x.* FROM claimius.user_claim x
        WHERE p_ids IS NULL AND p_user_ids IS NULL AND x.claim_id = ANY(p_claim_ids)
        UNION ALL
        SELECT x.* FROM claimius.user_claim x
        WHERE p_ids IS NULL AND p_user_ids IS NULL AND p_claim_ids IS NULL AND x.sa_owner_id = ANY(p_owner_ids)
    ) g
    WHERE (p_user_ids IS NULL OR g.user_id = ANY(p_user_ids))
      AND (p_claim_ids IS NULL OR g.claim_id = ANY(p_claim_ids))
      AND (p_owner_ids IS NULL OR g.sa_owner_id = ANY(p_owner_ids))
      AND (p_clients OR NOT EXISTS (SELECT 1 FROM claimius.samna_client sc WHERE sc.id = g.user_id))
$$;

COMMENT ON FUNCTION claimius.get_grants(UUID[], UUID[], UUID[], UUID[], BOOLEAN) IS 'The user_claim rows named by id in p_ids, held by a user in p_user_ids, granting a claim in p_claim_ids and owned by an organization in p_owner_ids, every given list applying and no list giving no rows. With p_clients false the grants a samna_client holds are left out. Soft deleted grants and grants outside their window are included, with no reader and no access filter: the caller applies sa_deleted_at, starts_at and ends_at. For the creator behind sa_created_by, the users a row was created by, and the holders of a claim or of the grants under an organization.';

DROP FUNCTION IF EXISTS claimius.get_bindings(TEXT, UUID[], UUID[]);

CREATE OR REPLACE FUNCTION claimius.get_bindings(
    p_object_type  TEXT DEFAULT NULL,
    p_object_ids   UUID[] DEFAULT NULL,
    p_claim_ids    UUID[] DEFAULT NULL
) RETURNS TABLE(
    id                UUID,
    claim_id          UUID,
    object_id         UUID,
    object_type       TEXT,
    reason            TEXT,
    scope             JSONB,
    sa_access         INTEGER,
    inherits          BOOLEAN,
    ref_id            UUID,
    sa_owner_id       UUID,
    sa_root_id        UUID,
    sa_created_by     UUID,
    sa_deleted_at     TIMESTAMPTZ,
    sa_created_at     TIMESTAMPTZ,
    sa_updated_at     TIMESTAMPTZ,
    txid              XID8,
    effective_access  INTEGER
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp AS $$
    SELECT b.id, b.claim_id, b.object_id, b.object_type, b.reason, b.scope, b.sa_access, b.inherits,
           b.ref_id, b.sa_owner_id, b.sa_root_id, b.sa_created_by, b.sa_deleted_at, b.sa_created_at,
           b.sa_updated_at, b.txid,
           claimius._effective_access(c.sa_access, b.sa_access)
    FROM (
        SELECT x.* FROM claimius.claim_object x
        WHERE x.object_type = p_object_type AND x.object_id = ANY(p_object_ids)
        UNION ALL
        SELECT x.* FROM claimius.claim_object x
        WHERE p_object_ids IS NULL AND x.claim_id = ANY(p_claim_ids)
        UNION ALL
        SELECT x.* FROM claimius.claim_object x
        WHERE p_object_ids IS NULL AND p_claim_ids IS NULL AND x.object_type = p_object_type
    ) b
             JOIN claimius.claim c ON c.id = b.claim_id
    WHERE (p_object_type IS NULL OR b.object_type = p_object_type)
      AND (p_claim_ids IS NULL OR b.claim_id = ANY(p_claim_ids))
$$;

COMMENT ON FUNCTION claimius.get_bindings(TEXT, UUID[], UUID[]) IS 'The claim_object rows on objects of p_object_type, on the ids in p_object_ids of that type, and of the claims in p_claim_ids, every given argument applying; ids without a type and no argument at all give no rows. Each row carries effective_access, the mask the binding gives: its claim''s mask narrowed by the binding''s, claim & expand(coalesce(binding, claim)). Soft deleted bindings are included, with no reader and no access filter: the caller applies sa_deleted_at and reads the claim through get_claims(ids, owner_ids). With get_grants on the claim ids these are the holders of the bindings on an object.';

CREATE OR REPLACE FUNCTION claimius.get_relations(
    p_user_id  UUID,
    p_ids      UUID[] DEFAULT NULL
) RETURNS SETOF claimius.user_relation
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp AS $$
    SELECT r.*
    FROM claimius.user_relation r
    WHERE r.user_id = p_user_id
      AND r.sa_deleted_at IS NULL
      AND (p_ids IS NULL OR r.id = ANY(p_ids))
$$;

COMMENT ON FUNCTION claimius.get_relations(UUID, UUID[]) IS 'The reader''s live user_relation rows, with p_ids only the ones named there. A relation is its user''s alone, the same rule resolve_access applies to claimius.user_relation, so a row of another user or a soft deleted row never comes back. The caller filters the rows further by object, pin, priority, parent, sibling or description.';

DROP FUNCTION IF EXISTS claimius.get_user_tokens(UUID[]);
CREATE OR REPLACE FUNCTION claimius.get_user_identities(
    p_user_ids  UUID[]
) RETURNS SETOF claimius.user_identity
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp AS $$
    SELECT t.*
    FROM claimius.user_identity t
    WHERE t.user_id = ANY(p_user_ids)
$$;

COMMENT ON FUNCTION claimius.get_user_identities(UUID[]) IS 'The user_identity rows of the users in p_user_ids, soft deleted rows included, with no reader and no access filter. Its sa_created_by is the grant that bound the user, the user''s creator.';

CREATE OR REPLACE FUNCTION claimius.get_object_types()
RETURNS TABLE(object_type TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp AS $$
    SELECT ti.object_type FROM claimius.table_info ti
$$;

COMMENT ON FUNCTION claimius.get_object_types() IS 'The schema qualified type of every registered table, internal ones included.';

CREATE OR REPLACE FUNCTION claimius.get_object_usage(
    p_user_id       UUID,
    p_object_ids    UUID[],
    p_object_types  TEXT[] DEFAULT NULL
) RETURNS TABLE(object_type TEXT, object_id UUID, sa_name TEXT, used_count BIGINT) AS $$
BEGIN
    PERFORM claimius.reconcile_if_pending(p_user_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    RETURN QUERY
        SELECT coalesce(t.obj_type, uo.object_type), t.obj_id, oi.sa_name, uo.used_count
        FROM unnest(p_object_ids, p_object_types) AS t(obj_id, obj_type)
                 LEFT JOIN claimius.user_object uo
                           ON uo.user_id = p_user_id
                          AND uo.object_id = t.obj_id
                          AND (t.obj_type IS NULL OR uo.object_type = t.obj_type)
                 LEFT JOIN claimius.object_info oi
                           ON oi.object_type = coalesce(t.obj_type, uo.object_type)
                          AND oi.object_id = t.obj_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_object_usage(UUID, UUID[], TEXT[]) IS 'For each object of p_object_ids, typed by the same position of p_object_types or of any type when that is NULL, its object_info name and the reader''s used_count, NULL when the reader holds no pair on it. Settles the reader''s share first, which folds its pending usage. For ordering what a reader sees by its own use.';

GRANT EXECUTE ON FUNCTION claimius.get_users(UUID[], UUID[], TEXT[], TEXT[])
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;
GRANT EXECUTE ON FUNCTION claimius.get_organizations(UUID[], UUID[], TEXT[])
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;
GRANT EXECUTE ON FUNCTION claimius.get_locations(UUID[], UUID[], TEXT[])
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;
GRANT EXECUTE ON FUNCTION claimius.get_claims(UUID[], UUID[])
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;
GRANT EXECUTE ON FUNCTION claimius.get_grants(UUID[], UUID[], UUID[], UUID[], BOOLEAN)
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;
GRANT EXECUTE ON FUNCTION claimius.get_bindings(TEXT, UUID[], UUID[])
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;
GRANT EXECUTE ON FUNCTION claimius.get_user_identities(UUID[])
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;
GRANT EXECUTE ON FUNCTION claimius.get_object_types()
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;
GRANT EXECUTE ON FUNCTION claimius.get_object_usage(UUID, UUID[], TEXT[])
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;
GRANT EXECUTE ON FUNCTION claimius.get_relations(UUID, UUID[])
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

DROP FUNCTION IF EXISTS claimius.get_owner_graph(UUID, UUID, INTEGER);
DROP FUNCTION IF EXISTS claimius.get_claim_graph(UUID, UUID, INTEGER);

CREATE OR REPLACE FUNCTION claimius._window_graph(
    p_rows      JSONB,
    p_user_id   UUID,
    p_width     INTEGER,
    p_sort      TEXT,
    p_next_id   UUID
) RETURNS TABLE(object_id UUID, object_type TEXT, label TEXT, parent_id UUID, data JSONB) AS $$
    WITH RECURSIVE node AS (
        SELECT e.ord,
               (e.value ->> 'object_id')::UUID AS object_id,
               e.value ->> 'object_type' AS object_type,
               e.value ->> 'label' AS label,
               NULLIF(e.value ->> 'parent_id', '')::UUID AS parent_id,
               e.value -> 'data' AS data
        FROM jsonb_array_elements(coalesce(p_rows, '[]'::JSONB)) WITH ORDINALITY AS e(value, ord)
    ),
    ordered AS (
        SELECT n.*,
               p.parent_key,
               row_number() OVER (
                   PARTITION BY p.parent_key, n.object_type
                   ORDER BY CASE WHEN p_sort = 'usage' THEN claimius._decayed_usage(uo.used_count, uo.last_used_at) ELSE 0 END DESC,
                            n.label, n.object_id, n.ord
               ) AS pos
        FROM node n
            CROSS JOIN LATERAL (
                SELECT CASE WHEN n.parent_id IN (SELECT x.object_id FROM node x) THEN n.parent_id END AS parent_key
            ) p
            LEFT JOIN claimius.user_object uo
                ON p_sort = 'usage'
               AND uo.user_id = p_user_id
               AND uo.object_type = n.object_type
               AND uo.object_id = n.object_id
    ),
    anchor AS (
        SELECT o.parent_key, o.object_type, o.pos
        FROM ordered o
        WHERE o.object_id = p_next_id
        ORDER BY o.ord
        LIMIT 1
    ),
    kept AS (
        SELECT o.ord, o.object_id
        FROM ordered o
        WHERE CASE
                  WHEN p_next_id IS NULL THEN o.parent_key IS NULL AND (p_width = 0 OR o.pos <= p_width)
                  ELSE EXISTS (
                      SELECT 1 FROM anchor a
                      WHERE a.parent_key IS NOT DISTINCT FROM o.parent_key
                        AND a.object_type = o.object_type
                        AND o.pos > a.pos
                        AND (p_width = 0 OR o.pos <= a.pos + p_width))
              END

        UNION

        SELECT c.ord, c.object_id
        FROM kept k
            JOIN ordered c ON c.parent_key = k.object_id
        WHERE p_width = 0 OR c.pos <= p_width
    )
    SELECT o.object_id, o.object_type, o.label, o.parent_id, o.data
    FROM ordered o
    WHERE o.ord IN (SELECT k.ord FROM kept k)
    ORDER BY o.ord
$$ LANGUAGE sql STABLE;

COMMENT ON FUNCTION claimius._window_graph(JSONB, UUID, INTEGER, TEXT, UUID) IS 'The nodes of a graph kept when each parent shows at most p_width children of each type, 0 meaning all, in name order or by the reader''s decayed usage with p_sort ''usage'', continuing after p_next_id when given.';

GRANT EXECUTE ON FUNCTION claimius._window_graph(JSONB, UUID, INTEGER, TEXT, UUID)
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius._window_links(JSONB, UUID, INTEGER, TEXT, UUID);
CREATE OR REPLACE FUNCTION claimius._window_links(
    p_links     JSONB,
    p_nodes     JSONB,
    p_user_id   UUID,
    p_width     INTEGER,
    p_sort      TEXT,
    p_next_id   UUID
) RETURNS JSONB AS $$
    WITH link AS (
        SELECT l.value AS link,
               l.value ->> 'source_type' AS source_type,
               (l.value ->> 'source_id')::UUID AS source_id,
               l.value ->> 'target_type' AS target_type,
               (l.value ->> 'target_id')::UUID AS target_id
        FROM jsonb_array_elements(coalesce(p_links, '[]'::JSONB)) AS l
    ),
    node AS (
        SELECT DISTINCT target_type AS short_type, target_id AS object_id, source_id AS parent_id FROM link
        UNION
        SELECT DISTINCT s.source_type, s.source_id, NULL::UUID FROM link s
        WHERE (s.source_id, s.source_type) NOT IN (SELECT t.target_id, t.target_type FROM link t)
        UNION
        SELECT DISTINCT n.value ->> 'object_type', (n.value ->> 'object_id')::UUID, NULL::UUID
        FROM jsonb_array_elements(coalesce(p_nodes, '[]'::JSONB)) AS n
        WHERE ((n.value ->> 'object_id')::UUID, n.value ->> 'object_type') NOT IN (SELECT t.target_id, t.target_type FROM link t)
    ),
    typed AS (
        SELECT n.short_type, n.object_id, n.parent_id,
               coalesce((SELECT ti.object_type FROM claimius.table_info ti
                         WHERE claimius.normalize_object_type(ti.object_type) = n.short_type
                         ORDER BY ti.object_type LIMIT 1), n.short_type) AS object_type
        FROM node n
    ),
    kept AS (
        SELECT w.object_id, w.object_type, w.parent_id
        FROM claimius._window_graph(
            (SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'object_id', t.object_id,
                        'object_type', t.object_type,
                        'label', coalesce(
                            (SELECT oi.sa_name FROM claimius.object_info oi WHERE oi.object_type = t.object_type AND oi.object_id = t.object_id),
                            (SELECT c.name FROM claimius.claim c WHERE t.object_type = 'claimius.claim' AND c.id = t.object_id),
                            (SELECT concat_ws(' ', su.first_name, su.last_name) FROM claimius.samna_user su
                             WHERE t.object_type = 'claimius.samna_user' AND su.id = t.object_id),
                            t.object_id::TEXT),
                        'parent_id', t.parent_id)), '[]'::JSONB)
             FROM typed t),
            p_user_id, p_width, p_sort, p_next_id) w
    )
    SELECT jsonb_build_object(
        'links', (
            SELECT coalesce(jsonb_agg(l.link), '[]'::JSONB)
            FROM link l
            WHERE EXISTS (
                SELECT 1 FROM kept k JOIN typed t ON t.object_id = k.object_id AND t.object_type = k.object_type
                WHERE t.short_type = l.target_type
                  AND k.object_id = l.target_id
                  AND k.parent_id IS NOT DISTINCT FROM l.source_id)),
        'node_ids', (
            SELECT coalesce(jsonb_agg(DISTINCT to_jsonb(k.object_id)), '[]'::JSONB)
            FROM kept k))
$$ LANGUAGE sql STABLE;

COMMENT ON FUNCTION claimius._window_links(JSONB, JSONB, UUID, INTEGER, TEXT, UUID) IS 'The links of a link graph kept by the window _window_graph gives its nodes, a link staying when its target is kept under its source, with node_ids, the ids of every kept node, p_nodes no link targets windowed as top nodes.';

GRANT EXECUTE ON FUNCTION claimius._window_links(JSONB, JSONB, UUID, INTEGER, TEXT, UUID)
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius.get_owner_graph(UUID, UUID, INTEGER, INTEGER);
CREATE OR REPLACE FUNCTION claimius.get_owner_graph(
    p_user_id          UUID,
    p_start_id         UUID DEFAULT NULL,
    p_depth            INTEGER DEFAULT 0,
    p_required_access  INTEGER DEFAULT 0,
    p_width            INTEGER DEFAULT 0,
    p_sort             TEXT DEFAULT 'name',
    p_next_id          UUID DEFAULT NULL
) RETURNS TABLE(object_id UUID, object_type TEXT, label TEXT, parent_id UUID, data JSONB) AS $$
DECLARE
    v_root_ids      UUID[];
    v_table         RECORD;
    v_sql           TEXT;
    v_rows          JSONB;
BEGIN
    IF p_sort IS NULL OR p_sort NOT IN ('name', 'usage') OR p_width IS NULL OR p_width < 0 THEN
        RAISE EXCEPTION 'graph window: p_sort is name or usage and p_width at least 0' USING ERRCODE = '22023';
    END IF;

    PERFORM claimius.reconcile_if_pending(p_user_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    CREATE TEMP TABLE IF NOT EXISTS _owner_graph_rows (
        object_id UUID, object_type TEXT, label TEXT, parent_id UUID, data JSONB
    ) ON COMMIT DROP;
    DELETE FROM _owner_graph_rows;

    IF p_start_id IS NULL THEN
        SELECT array_agg(o.id) INTO v_root_ids
        FROM claimius.organization o
        WHERE TRUE
          AND o.sa_deleted_at IS NULL
          AND o.sa_owner_id = o.id
          AND o.id IN (
            SELECT g.object_id FROM claimius.get_objects(p_user_id, 'claimius.organization', p_required_access) g
        );
    ELSE
        SELECT ARRAY[o.id] INTO v_root_ids
        FROM claimius.organization o
        WHERE TRUE
          AND o.id = p_start_id
          AND o.sa_deleted_at IS NULL
          AND o.id IN (
            SELECT g.object_id FROM claimius.get_objects(p_user_id, 'claimius.organization', p_required_access) g
        );
    END IF;

    IF v_root_ids IS NULL OR array_length(v_root_ids, 1) IS NULL THEN
        RETURN;
    END IF;

    INSERT INTO _owner_graph_rows (object_id, object_type, label, parent_id, data)
        WITH RECURSIVE org_walk AS (
            SELECT o.id, o.name::TEXT AS name, o.description, o.type::TEXT AS type, o.sa_level,
                   o.sa_owner_id, 0 AS lvl
            FROM claimius.organization o
            WHERE TRUE
              AND o.sa_deleted_at IS NULL
              AND o.id = ANY(v_root_ids)
            UNION ALL
            SELECT c.id, c.name::TEXT, c.description, c.type::TEXT, c.sa_level,
                   c.sa_owner_id, w.lvl + 1
            FROM claimius.organization c
                     JOIN org_walk w ON c.sa_owner_id = w.id
            WHERE TRUE
              AND c.sa_deleted_at IS NULL
              AND c.id <> c.sa_owner_id
              AND (p_depth = 0 OR w.lvl + 1 <= p_depth)
        )
        SELECT w.id ,
               'claimius.organization'::TEXT ,
               w.name::TEXT ,
               CASE WHEN w.id = w.sa_owner_id OR (w.lvl = 0 AND p_start_id IS NULL) THEN NULL
                    ELSE w.sa_owner_id
                   END ,
               jsonb_build_object(
                       'access', uo.sa_access, 'scope', uo.scope,
                       'level', w.sa_level,
                       'description', w.description,
                       'type', w.type,
                       'owner_id', w.sa_owner_id
               )
        FROM org_walk w
                 LEFT JOIN claimius.user_object uo
                           ON uo.object_id = w.id
                               AND uo.object_type = 'claimius.organization'
                               AND uo.user_id = p_user_id
        WHERE w.id IN (
            SELECT g.object_id FROM claimius.get_objects(p_user_id, 'claimius.organization', p_required_access) g
        );

    CREATE TEMP TABLE IF NOT EXISTS _owner_graph_orgs (org_id UUID PRIMARY KEY) ON COMMIT DROP;
    DELETE FROM _owner_graph_orgs;

    INSERT INTO _owner_graph_orgs(org_id)
    WITH RECURSIVE org_walk AS (
        SELECT o.id, 0 AS lvl
        FROM claimius.organization o
        WHERE TRUE
          AND o.sa_deleted_at IS NULL
          AND o.id = ANY(v_root_ids)
        UNION ALL
        SELECT c.id, w.lvl + 1
        FROM claimius.organization c
                 JOIN org_walk w ON c.sa_owner_id = w.id
        WHERE TRUE
          AND c.sa_deleted_at IS NULL
          AND c.id <> c.sa_owner_id
          AND (p_depth = 0 OR w.lvl + 1 <= p_depth)
    )
    SELECT id FROM org_walk;

    INSERT INTO _owner_graph_rows (object_id, object_type, label, parent_id, data)
        SELECT l.id ,
               'claimius.location'::TEXT ,
               l.name::TEXT ,
               CASE WHEN l.sa_parent_id = l.id THEN l.sa_owner_id ELSE l.sa_parent_id END ,
               jsonb_build_object(
                       'access', uo.sa_access, 'scope', uo.scope,
                       'level', l.sa_level,
                       'description', l.description,
                       'type', l.type,
                       'owner_id', l.sa_owner_id,
                       'longitude', l.longitude,
                       'latitude', l.latitude
               )
        FROM claimius.location l
                 LEFT JOIN claimius.user_object uo
                           ON uo.object_id = l.id
                               AND uo.object_type = 'claimius.location'
                               AND uo.user_id = p_user_id
        WHERE TRUE
          AND l.sa_deleted_at IS NULL
          AND l.sa_owner_id IN (SELECT org_id FROM _owner_graph_orgs)
          AND l.id IN (
            SELECT g.object_id FROM claimius.get_objects(p_user_id, 'claimius.location', p_required_access) g
        );

    FOR v_table IN
        SELECT claimius.table_info.object_type,
               claimius.table_info.has_sa_owner_id,
               claimius.table_info.has_sa_location_id,
               claimius.table_info.has_sa_parent_id,
               claimius.table_info.has_sa_deleted_at
        FROM claimius.table_info
        WHERE (claimius.table_info.has_sa_owner_id OR claimius.table_info.has_sa_location_id)
          AND claimius.table_info.object_type <> 'claimius.organization'
          AND claimius.table_info.object_type <> 'claimius.location'
          AND claimius.table_info.object_type <> 'claimius.samna_user'
        LOOP
            v_sql := format($f$
            SELECT t.id::UUID,
                   %L::TEXT,
                   coalesce(oi.sa_name, t.id::TEXT)::TEXT,
                   CASE
                       %s
                       %s
                       %s
                       ELSE NULL::UUID
                   END,
                   jsonb_build_object(
                       'access', uo.sa_access, 'scope', uo.scope,
                       'level', NULL::INTEGER,
                       'description', oi.sa_description,
                       'owner_id', oi.sa_owner_id,
                       'location_id', oi.sa_location_id
                   )
            FROM %I.%I t
            JOIN claimius.user_object uo
              ON uo.object_id = t.id
             AND uo.object_type = %L
             AND uo.user_id = $1
             AND (uo.sa_access & $2) = $2
            LEFT JOIN claimius.object_info oi
              ON oi.object_type = %L
             AND oi.object_id = t.id
            WHERE %s
              AND (
                  %s
                  %s
              )
            ORDER BY oi.sa_owner_id, oi.sa_name, t.id
        $f$,
                            v_table.object_type,
                            CASE WHEN v_table.has_sa_parent_id THEN 'WHEN t.sa_parent_id IS NOT NULL AND t.sa_parent_id <> t.id THEN t.sa_parent_id' ELSE '' END,
                            CASE WHEN v_table.has_sa_location_id THEN 'WHEN t.sa_location_id IS NOT NULL THEN t.sa_location_id' ELSE '' END,
                            CASE WHEN v_table.has_sa_owner_id THEN 'WHEN t.sa_owner_id IS NOT NULL AND t.sa_owner_id <> t.id THEN t.sa_owner_id' ELSE '' END,
                            split_part(v_table.object_type, '.', 1),
                            split_part(v_table.object_type, '.', 2),
                            v_table.object_type,
                            v_table.object_type,
                            CASE WHEN v_table.has_sa_deleted_at THEN 't.sa_deleted_at IS NULL' ELSE 'TRUE' END,
                            CASE WHEN v_table.has_sa_owner_id THEN 't.sa_owner_id IN (SELECT org_id FROM _owner_graph_orgs)' ELSE 'FALSE' END,
                            CASE WHEN v_table.has_sa_location_id THEN ' OR EXISTS (SELECT 1 FROM claimius.location loc WHERE loc.id = t.sa_location_id AND loc.sa_owner_id IN (SELECT org_id FROM _owner_graph_orgs))' ELSE '' END
                     );

            EXECUTE 'INSERT INTO _owner_graph_rows (object_id, object_type, label, parent_id, data) ' || v_sql USING p_user_id, p_required_access;
        END LOOP;

    IF p_width = 0 AND p_next_id IS NULL THEN
        RETURN QUERY SELECT r.object_id, r.object_type, r.label, r.parent_id, r.data FROM _owner_graph_rows r;
        RETURN;
    END IF;

    SELECT jsonb_agg(to_jsonb(r)) INTO v_rows FROM _owner_graph_rows r;
    RETURN QUERY SELECT * FROM claimius._window_graph(v_rows, p_user_id, p_width, p_sort, p_next_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp SET plan_cache_mode = force_custom_plan;

COMMENT ON FUNCTION claimius.get_owner_graph(UUID, UUID, INTEGER, INTEGER, INTEGER, TEXT, UUID) IS 'Ownership graph (orgs, locations, registered tables with sa_owner_id or sa_location_id) for the user. Optional start org and depth limit, and a window of p_width children of each type per parent in name or usage order continuing after p_next_id.';

GRANT EXECUTE ON FUNCTION claimius.get_owner_graph(UUID, UUID, INTEGER, INTEGER, INTEGER, TEXT, UUID)
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius.get_claim_graph(UUID, UUID, INTEGER, INTEGER);
CREATE OR REPLACE FUNCTION claimius.get_claim_graph(
    p_user_id          UUID,
    p_start_id         UUID DEFAULT NULL,
    p_depth            INTEGER DEFAULT 0,
    p_required_access  INTEGER DEFAULT 0,
    p_width            INTEGER DEFAULT 0,
    p_sort             TEXT DEFAULT 'name',
    p_next_id          UUID DEFAULT NULL
) RETURNS TABLE(object_id UUID, object_type TEXT, label TEXT, parent_id UUID, data JSONB) AS $$
DECLARE
    v_claim_ids     UUID[];
    v_user_row_id   UUID;
    v_cacheable     BOOLEAN;
    v_graph         JSONB;
    v_snapshot      PG_SNAPSHOT;
    v_pending       INTEGER;
BEGIN
    IF p_sort IS NULL OR p_sort NOT IN ('name', 'usage') OR p_width IS NULL OR p_width < 0 THEN
        RAISE EXCEPTION 'graph window: p_sort is name or usage and p_width at least 0' USING ERRCODE = '22023';
    END IF;

    PERFORM claimius.reconcile_if_pending(p_user_id);
    PERFORM claimius._settle_directory(p_user_id);
    v_pending := claimius._settle_user_users_diff(p_user_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    v_cacheable := (p_start_id IS NULL AND p_depth = 0 AND p_required_access = 0);

    IF v_cacheable AND v_pending = 0 THEN
        SELECT c.graph INTO v_graph
        FROM claimius.claim_graph_cache c
        WHERE c.user_id = p_user_id
          AND NOT EXISTS (
              SELECT 1
              FROM claimius.user_claim uc
              WHERE uc.user_id = p_user_id
                AND (NOT pg_visible_in_snapshot(uc.txid, c.snapshot)
                     OR EXISTS (
                         SELECT 1 FROM claimius.claim cl
                         WHERE cl.id = uc.claim_id AND NOT pg_visible_in_snapshot(cl.txid, c.snapshot))
                     OR EXISTS (
                         SELECT 1 FROM claimius.claim_object co
                         WHERE co.claim_id = uc.claim_id AND NOT pg_visible_in_snapshot(co.txid, c.snapshot))));
    END IF;

    IF v_graph IS NULL THEN
        v_snapshot := pg_current_snapshot();
        IF p_start_id IS NULL THEN
            SELECT array_agg(uc.claim_id) INTO v_claim_ids
            FROM claimius.user_claim uc
                     JOIN claimius.claim c ON c.id = uc.claim_id
            WHERE uc.user_id = p_user_id
              AND uc.sa_deleted_at IS NULL
              AND c.sa_deleted_at IS NULL
              AND (p_required_access = 0 OR (c.sa_access & p_required_access) = p_required_access);
        ELSE
            SELECT array_agg(c.id) INTO v_claim_ids
            FROM claimius.claim c
            WHERE c.id = p_start_id
              AND c.sa_deleted_at IS NULL
              AND (p_required_access = 0 OR (c.sa_access & p_required_access) = p_required_access);
        END IF;

        IF v_claim_ids IS NULL OR array_length(v_claim_ids, 1) IS NULL THEN
            RETURN;
        END IF;

        SELECT u.id INTO v_user_row_id
        FROM claimius.samna_user u
        WHERE u.user_id = p_user_id
          AND u.sa_deleted_at IS NULL
        LIMIT 1;

        WITH grant_anchors AS (
            SELECT uo.object_id          AS uo_object_id,
                   uo.object_type        AS uo_object_type,
                   uo.sa_access          AS uo_access,
                   uo.scope              AS uo_scope,
                   oi.sa_name            AS uo_name,
                   oi.sa_description     AS uo_description,
                   oi.sa_owner_id        AS uo_owner_id,
                   oi.sa_location_id     AS uo_location_id,
                   (e->>'claim_id')::UUID  AS claim_id,
                   e->>'tree_type'         AS tree_type,
                   CASE WHEN e->>'tree_type' = 'direct'
                        THEN uo.object_type
                        ELSE e -> 'cascaded_from' ->> 'type' END  AS anchor_type,
                   CASE WHEN e->>'tree_type' = 'direct'
                        THEN uo.object_id
                        ELSE (e -> 'cascaded_from' ->> 'id')::UUID END  AS anchor_id
            FROM claimius.user_object uo
                     LEFT JOIN claimius.object_info oi
                          ON oi.object_type = uo.object_type
                              AND oi.object_id = uo.object_id
                     CROSS JOIN LATERAL jsonb_array_elements(uo.grants) e
            WHERE p_start_id IS NULL
              AND uo.user_id = p_user_id
              AND (p_required_access = 0 OR (uo.sa_access & p_required_access) = p_required_access)
              AND (e->>'claim_id')::UUID = ANY(v_claim_ids)
              AND (p_depth = 0 OR e->>'tree_type' = 'direct')
        ),
        reach AS (
            SELECT DISTINCT ON (co.id, ii.descendant_type, ii.descendant_id)
                   co.id                AS co_id,
                   ii.descendant_type   AS object_type,
                   ii.descendant_id     AS object_id,
                   ii.tree_type::TEXT   AS tree_type,
                   ii.depth             AS depth,
                   claimius._effective_access(c.sa_access, co.sa_access) AS access,
                   co.scope             AS scope
            FROM claimius.claim_object co
                     JOIN claimius.claim c ON c.id = co.claim_id AND c.sa_deleted_at IS NULL
                     JOIN claimius.inheritance_info ii
                          ON ii.ancestor_type = co.object_type
                              AND ii.ancestor_id = co.object_id
                              AND (ii.depth = 0 OR (c.inherits AND co.inherits AND (p_depth = 0 OR ii.depth <= p_depth)))
            WHERE p_start_id IS NOT NULL
              AND co.sa_deleted_at IS NULL
              AND co.object_id IS NOT NULL
              AND co.object_type <> 'claimius.claim'
              AND co.claim_id = ANY(v_claim_ids)
            ORDER BY co.id, ii.descendant_type, ii.descendant_id, ii.depth
        ),
        self_node AS (
            SELECT u.id                                                                     AS object_id,
                   'claimius.samna_user'::TEXT                                              AS object_type,
                   coalesce(u.first_name || ' ' || u.last_name, u.email, u.user_id::TEXT)::TEXT  AS label,
                   NULL::UUID                                                               AS parent_id,
                   jsonb_build_object(
                       'access', NULL::INTEGER,
                       'scope', NULL::JSONB,
                       'level', NULL::INTEGER,
                       'user_id', u.user_id,
                       'email', u.email,
                       'external_id', u.external_id,
                       'status', u.status
                   )                                                                        AS data
            FROM claimius.samna_user u
            WHERE u.id = v_user_row_id
              AND p_start_id IS NULL
        ),
        other_users_node AS (
            SELECT u.id                                                                     AS object_id,
                   'claimius.samna_user'::TEXT                                              AS object_type,
                   coalesce(u.first_name || ' ' || u.last_name, u.email, u.user_id::TEXT)::TEXT  AS label,
                   v_user_row_id                                                            AS parent_id,
                   jsonb_build_object(
                       'access', uo.sa_access, 'scope', uo.scope,
                       'level', NULL::INTEGER,
                       'user_id', u.user_id,
                       'email', u.email,
                       'external_id', u.external_id,
                       'status', u.status
                   )                                                                        AS data
            FROM claimius.samna_user u
                     JOIN claimius._user_users_for_viewer(p_user_id) uu
                          ON uu.target_user_id = u.user_id
                     LEFT JOIN claimius.user_object uo
                          ON uo.object_id = u.id
                              AND uo.object_type = 'claimius.samna_user'
                              AND uo.user_id = p_user_id
            WHERE TRUE
              AND u.sa_deleted_at IS NULL
              AND u.id <> v_user_row_id
              AND p_start_id IS NULL
        ),
        user_claim_node AS (
            SELECT uc.id                AS object_id,
                   'claimius.user_claim'::TEXT  AS object_type,
                   c.name::TEXT         AS label,
                   v_user_row_id        AS parent_id,
                   jsonb_build_object(
                       'access', NULL::INTEGER,
                       'scope', NULL::JSONB,
                       'level', NULL::INTEGER,
                       'claim_id', uc.claim_id,
                       'starts_at', uc.starts_at,
                       'ends_at', uc.ends_at,
                       'reason', uc.reason
                   )                    AS data
            FROM claimius.user_claim uc
                     JOIN claimius.claim c ON c.id = uc.claim_id
            WHERE uc.user_id = p_user_id
              AND uc.sa_deleted_at IS NULL
              AND uc.claim_id = ANY(v_claim_ids)
        ),
        claim_node AS (
            SELECT c.id                 AS object_id,
                   'claimius.claim'::TEXT  AS object_type,
                   c.name::TEXT         AS label,
                   NULL::UUID           AS parent_id,
                   jsonb_build_object(
                       'access', c.sa_access,
                       'scope', NULL::JSONB,
                       'level', NULL::INTEGER,
                       'description', c.description,
                       'inherits', c.inherits,
                       'type', c.type
                   )                    AS data
            FROM claimius.claim c
            WHERE TRUE
              AND c.sa_deleted_at IS NULL
              AND c.id = ANY(v_claim_ids)
        ),
        claim_object_node AS (
            SELECT co.id                AS object_id,
                   'claimius.claim_object'::TEXT  AS object_type,
                   coalesce(oi.sa_name, co.object_id::TEXT, '')::TEXT  AS label,
                   co.claim_id          AS parent_id,
                   jsonb_build_object(
                       'access', co.sa_access,
                       'scope', co.scope,
                       'level', NULL::INTEGER,
                       'target_object_id', co.object_id,
                       'target_object_type', co.object_type,
                       'inherits', co.inherits
                   )                    AS data
            FROM claimius.claim_object co
                     LEFT JOIN claimius.user_object uo
                          ON uo.object_id = co.object_id
                              AND uo.object_type = co.object_type
                              AND uo.user_id = p_user_id
                     LEFT JOIN claimius.object_info oi
                          ON oi.object_type = uo.object_type
                              AND oi.object_id = uo.object_id
            WHERE TRUE
              AND co.sa_deleted_at IS NULL
              AND co.claim_id = ANY(v_claim_ids)
        ),
        object_node AS (
            SELECT ga.uo_object_id      AS object_id,
                   ga.uo_object_type    AS object_type,
                   coalesce(ga.uo_name, ga.uo_object_id::TEXT)::TEXT  AS label,
                   co.id                AS parent_id,
                   jsonb_build_object(
                       'access', ga.uo_access,
                       'scope', ga.uo_scope,
                       'level', NULL::INTEGER,
                       'description', ga.uo_description,
                       'owner_id', ga.uo_owner_id,
                       'location_id', ga.uo_location_id,
                       'tree_type', ga.tree_type
                   )                    AS data
            FROM grant_anchors ga
                     JOIN claimius.claim_object co
                          ON TRUE
                              AND co.claim_id = ga.claim_id
                              AND co.object_type = ga.anchor_type
                              AND co.object_id = ga.anchor_id
                              AND co.sa_deleted_at IS NULL
            UNION ALL
            SELECT r.object_id            AS object_id,
                   r.object_type          AS object_type,
                   coalesce(oi.sa_name, r.object_id::TEXT)::TEXT  AS label,
                   r.co_id                AS parent_id,
                   jsonb_build_object(
                       'access', r.access & 15,
                       'deny', (r.access & 16) <> 0,
                       'scope', r.scope,
                       'level', r.depth,
                       'tree_type', r.tree_type
                   )                      AS data
            FROM reach r
                     LEFT JOIN claimius.user_object uo
                          ON uo.object_id = r.object_id
                              AND uo.object_type = r.object_type
                              AND uo.user_id = p_user_id
                     LEFT JOIN claimius.object_info oi
                          ON oi.object_type = uo.object_type
                              AND oi.object_id = uo.object_id
        ),
        all_nodes AS (
            SELECT * FROM self_node
            UNION ALL
            SELECT * FROM other_users_node
            UNION ALL
            SELECT * FROM user_claim_node
            UNION ALL
            SELECT * FROM claim_node
            UNION ALL
            SELECT * FROM claim_object_node
            UNION ALL
            SELECT * FROM object_node
        )
        SELECT jsonb_agg(jsonb_build_object(
                    'object_id', n.object_id,
                    'object_type', n.object_type,
                    'label', n.label,
                    'parent_id', n.parent_id,
                    'data', n.data
               )) INTO v_graph
        FROM all_nodes n;

        IF v_graph IS NULL THEN
            v_graph := '[]'::JSONB;
        END IF;

        IF v_cacheable THEN
            DECLARE
                v_lock_timeout TEXT := current_setting('lock_timeout');
            BEGIN
                PERFORM set_config('lock_timeout', claimius._settle_lock_timeout(), TRUE);
                INSERT INTO claimius.claim_graph_cache (user_id, graph, snapshot)
                VALUES (p_user_id, v_graph, v_snapshot)
                ON CONFLICT (user_id) DO UPDATE
                    SET graph = EXCLUDED.graph,
                        snapshot = EXCLUDED.snapshot;
                PERFORM set_config('lock_timeout', v_lock_timeout, TRUE);
            EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
                PERFORM set_config('lock_timeout', v_lock_timeout, TRUE);
            END;
        END IF;
    END IF;

    IF p_width = 0 AND p_next_id IS NULL THEN
        RETURN QUERY
            SELECT (e->>'object_id')::UUID,
                   e->>'object_type',
                   e->>'label',
                   NULLIF(e->>'parent_id', '')::UUID,
                   e->'data'
            FROM jsonb_array_elements(v_graph) AS e;
        RETURN;
    END IF;

    RETURN QUERY SELECT * FROM claimius._window_graph(v_graph, p_user_id, p_width, p_sort, p_next_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp SET plan_cache_mode = force_custom_plan;

COMMENT ON FUNCTION claimius.get_claim_graph(UUID, UUID, INTEGER, INTEGER, INTEGER, TEXT, UUID) IS 'Access graph: user, other users seen, claims, user_claims, claim_object bindings, reachable objects. Optional start claim and depth limit, and a window of p_width children of each type per parent in name or usage order continuing after p_next_id. Default shape served from claimius.claim_graph_cache while every grant, claim and binding of the user was written by a transaction visible in the snapshot taken before the cached graph was built. The cache row is written under the settle lock_timeout and skipped when a writer holds it, so a read never waits on a writer.';

GRANT EXECUTE ON FUNCTION claimius.get_claim_graph(UUID, UUID, INTEGER, INTEGER, INTEGER, TEXT, UUID)
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius._invalidate_claim_graph_cache()
    RETURNS TRIGGER AS $$
DECLARE
    v_user_id   UUID;
BEGIN
    IF TG_TABLE_NAME = 'user_object' AND TG_OP = 'UPDATE' THEN
        DELETE FROM claimius.claim_graph_cache c
        USING (SELECT DISTINCT n.user_id FROM changed n) u
        WHERE c.user_id = u.user_id;
        RETURN NULL;
    ELSIF TG_TABLE_NAME = 'user_object' THEN
        DELETE FROM claimius.claim_graph_cache c
        USING (SELECT DISTINCT x.user_id FROM changed x) u
        WHERE c.user_id = u.user_id;
        RETURN NULL;
    ELSIF TG_TABLE_NAME = 'user_users' THEN
        DELETE FROM claimius.claim_graph_cache c
        USING (SELECT DISTINCT x.viewer_id FROM changed x) u
        WHERE c.user_id = u.viewer_id;
        RETURN NULL;
    ELSIF TG_TABLE_NAME = 'samna_user' THEN
        v_user_id := COALESCE(NEW.user_id, OLD.user_id);
        DELETE FROM claimius.claim_graph_cache
        WHERE TRUE AND user_id = v_user_id;
    ELSIF TG_TABLE_NAME = 'object_info' THEN
        DELETE FROM claimius.claim_graph_cache c
        USING claimius.user_object uo
        WHERE uo.object_type = NEW.object_type
          AND uo.object_id = NEW.object_id
          AND c.user_id = uo.user_id;
    END IF;

    RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius._invalidate_claim_graph_cache() IS 'Trigger function. Drops claim_graph_cache rows affected by writes to user_object and user_users, once per statement over its transition table, and by writes to object_info and samna_user, per row. A claim or binding change is caught on read by get_claim_graph.';

GRANT EXECUTE ON FUNCTION claimius._invalidate_claim_graph_cache()
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius.search_objects(UUID, UUID, TEXT, TEXT[], INTEGER, INTEGER, INTEGER);
DROP FUNCTION IF EXISTS claimius.search(UUID, UUID, TEXT, TEXT[], INTEGER, UUID[], UUID[], INTEGER, INTEGER);

DROP FUNCTION IF EXISTS claimius.search(UUID, TEXT, TEXT[], INTEGER, UUID[], UUID[], UUID[], UUID, TEXT, UUID[], INTEGER, INTEGER);
CREATE OR REPLACE FUNCTION claimius.search(
    p_user_id          UUID,
    p_query            TEXT,
    p_object_types     TEXT[] DEFAULT NULL,
    p_required_access  INTEGER DEFAULT 0,
    p_limit            INTEGER DEFAULT 20,
    p_offset           INTEGER DEFAULT 0
) RETURNS TABLE(
                   object_id           UUID,
                   object_type         TEXT,
                   user_claim_id       UUID,
                   name                TEXT,
                   description         TEXT,
                   link                TEXT,
                   sa_access           INTEGER,
                   scope               JSONB,
                   owner_id            UUID,
                   location_id         UUID,
                   is_direct_grant     BOOLEAN,
                   rank                REAL
               ) AS $$
DECLARE
    v_tsquery   TSQUERY;
    v_has_query BOOLEAN := FALSE;
BEGIN
    PERFORM claimius.reconcile_if_pending(p_user_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    IF btrim(coalesce(p_query, '')) <> '' THEN
        v_tsquery   := to_tsquery('simple', regexp_replace(websearch_to_tsquery('simple', p_query)::TEXT, '''([^'']+)''', '''\1'':*', 'g'));
        v_has_query := numnode(v_tsquery) > 0;
    END IF;

    RETURN QUERY
        SELECT
            claimius.user_object.object_id,
            claimius.user_object.object_type,
            best.user_claim_id,
            oi.sa_name,
            oi.sa_description,
            oi.sa_link,
            claimius.user_object.sa_access,
            claimius.user_object.scope,
            oi.sa_owner_id,
            oi.sa_location_id,
            (claimius.user_object.direct_grant AND best.user_claim_id IS NULL),
            ((CASE WHEN v_has_query THEN ts_rank(oi.search_vector, v_tsquery) ELSE 0 END) + claimius._decayed_usage(claimius.user_object.used_count, claimius.user_object.last_used_at))::REAL
        FROM claimius.user_object
                 LEFT JOIN LATERAL claimius._best_grant(claimius.user_object.grants, p_required_access) best ON TRUE
                 JOIN claimius.object_info oi
                      ON oi.object_type = claimius.user_object.object_type
                     AND oi.object_id = claimius.user_object.object_id
        WHERE claimius.user_object.user_id = p_user_id
          AND (claimius.user_object.sa_access & p_required_access) = p_required_access
          AND (NOT v_has_query OR oi.search_vector @@ v_tsquery)
          AND (p_object_types IS NULL OR claimius.user_object.object_type = ANY(p_object_types))
          AND (best.user_claim_id IS NOT NULL OR claimius.user_object.direct_grant)
        ORDER BY 12 DESC, 1
        LIMIT p_limit OFFSET p_offset;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.search(UUID, TEXT, TEXT[], INTEGER, INTEGER, INTEGER) IS 'Full text search over accessible objects whose mask covers p_required_access. An empty query lists them, ranked by the reader''s decayed usage. user_claim_id is the actor token from the strongest surviving claim grant per object.';

CREATE OR REPLACE FUNCTION claimius._search_scope_smaller(
    p_user_id      UUID,
    p_object_types TEXT[],
    p_tree         claimius.tree_type,
    p_scope_type   TEXT,
    p_scope_ids    UUID[]
) RETURNS BOOLEAN AS $$
DECLARE
    v_k     INTEGER := 64;
    v_pairs INTEGER;
    v_scope INTEGER;
BEGIN
    LOOP
        SELECT count(*) INTO v_pairs FROM (
            SELECT 1 FROM claimius.user_object uo
            WHERE uo.user_id = p_user_id
              AND (p_object_types IS NULL OR uo.object_type = ANY(p_object_types))
            LIMIT v_k
        ) x;
        SELECT count(*) INTO v_scope FROM (
            SELECT 1 FROM claimius.inheritance_info ii
            WHERE ii.ancestor_type = p_scope_type
              AND ii.ancestor_id   = ANY(p_scope_ids)
              AND ii.tree_type     = p_tree
              AND (p_object_types IS NULL OR ii.descendant_type = ANY(p_object_types))
            LIMIT v_k
        ) x;
        IF v_pairs < v_k OR v_scope < v_k THEN
            RETURN v_scope <= v_pairs;
        END IF;
        v_k := v_k * 4;
    END LOOP;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius._search_scope_smaller(UUID, TEXT[], claimius.tree_type, TEXT, UUID[]) IS 'True when the scope''s closure rows are no more than the reader''s pairs of the types. Counts both up to k, from 64 and four times larger per round, and stops at the first round where one falls short, so the cost is linear in the smaller of the two.';

GRANT EXECUTE ON FUNCTION claimius._search_scope_smaller(UUID, TEXT[], claimius.tree_type, TEXT, UUID[])
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius._search_text_smaller(
    p_user_id      UUID,
    p_object_types TEXT[],
    p_tsquery      TSQUERY
) RETURNS BOOLEAN AS $$
DECLARE
    v_plan    JSONB;
    v_matches NUMERIC;
    v_pairs   NUMERIC;
BEGIN
    EXECUTE 'EXPLAIN (FORMAT JSON) SELECT 1 FROM claimius.object_info oi WHERE oi.search_vector @@ $1 AND ($2::TEXT[] IS NULL OR oi.object_type = ANY($2))'
        INTO v_plan USING p_tsquery, p_object_types;
    v_matches := (v_plan -> 0 -> 'Plan' ->> 'Plan Rows')::NUMERIC;
    EXECUTE 'EXPLAIN (FORMAT JSON) SELECT 1 FROM claimius.user_object uo WHERE uo.user_id = $1 AND ($2::TEXT[] IS NULL OR uo.object_type = ANY($2))'
        INTO v_plan USING p_user_id, p_object_types;
    v_pairs := (v_plan -> 0 -> 'Plan' ->> 'Plan Rows')::NUMERIC;
    RETURN v_matches < v_pairs;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius._search_text_smaller(UUID, TEXT[], TSQUERY) IS 'True when the planner''s estimate of the objects matching the query is below its estimate of the reader''s pairs of the types, so search reads the query''s postings in idx_object_info_search and probes the reader''s pair per match instead of reading the reader''s range. Both are plan estimates, so the choice reads no index entry.';

GRANT EXECUTE ON FUNCTION claimius._search_text_smaller(UUID, TEXT[], TSQUERY)
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius._search_source_hits(
    p_query        TEXT,
    p_object_types TEXT[],
    p_scope_ids    UUID[]
) RETURNS claimius.search_hit[] AS $$
DECLARE
    v_source RECORD;
    v_part   claimius.search_hit[];
    v_hits   claimius.search_hit[] := ARRAY[]::claimius.search_hit[];
BEGIN
    FOR v_source IN
        SELECT ss.object_type, ss.fn::oid::regproc AS fn
        FROM claimius.search_source ss
        WHERE p_object_types IS NULL OR ss.object_type = ANY(p_object_types)
        ORDER BY ss.object_type
    LOOP
        EXECUTE format(
            'SELECT coalesce(array_agg(ROW(%L, s.object_id, least(greatest(s.score, 0), 1))::claimius.search_hit), ARRAY[]::claimius.search_hit[]) FROM %s($1, $2, $3) s',
            v_source.object_type, v_source.fn
        ) INTO v_part USING v_source.object_type, p_query, p_scope_ids;
        v_hits := v_hits || v_part;
    END LOOP;
    RETURN v_hits;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius._search_source_hits(TEXT, TEXT[], UUID[]) IS 'The rows every registered search source of the requested types returns for the query and the scope ids, each score clamped to [0, 1]. The caller keeps a row only where the reader holds a pair on it.';

GRANT EXECUTE ON FUNCTION claimius._search_source_hits(TEXT, TEXT[], UUID[])
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.upsert_search_source(
    p_object_type TEXT,
    p_fn          REGPROCEDURE
) RETURNS claimius.search_source AS $$
DECLARE
    v_row claimius.search_source;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM claimius.table_info ti WHERE ti.object_type = p_object_type) THEN
        RAISE EXCEPTION 'object type % is not registered', p_object_type USING ERRCODE = 'P0404';
    END IF;
    IF (SELECT ARRAY(SELECT t::regtype::text FROM unnest(p.proargtypes) t) FROM pg_proc p WHERE p.oid = p_fn) <> ARRAY['text', 'text', 'uuid[]'] THEN
        RAISE EXCEPTION 'search source % must take (text, text, uuid[])', p_fn USING ERRCODE = '22023';
    END IF;
    INSERT INTO claimius.search_source (object_type, fn)
    VALUES (p_object_type, p_fn)
    ON CONFLICT (object_type) DO UPDATE SET fn = EXCLUDED.fn, sa_updated_at = now()
    RETURNING * INTO v_row;
    RETURN v_row;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.upsert_search_source(TEXT, REGPROCEDURE) IS 'Registers the search source of a registered object type: a function (object_type text, query text, scope_ids uuid[]) returning (object_id uuid, score real) over the host''s own rows of that type. search adds its rows for a non empty query, each kept only where the reader holds a pair on it, with the pair''s grant and field scope.';

CREATE OR REPLACE FUNCTION claimius.delete_search_source(p_object_type TEXT) RETURNS VOID AS $$
BEGIN
    DELETE FROM claimius.search_source WHERE object_type = p_object_type;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.delete_search_source(TEXT) IS 'Removes the search source of an object type.';

GRANT EXECUTE ON FUNCTION claimius.upsert_search_source(TEXT, REGPROCEDURE), claimius.delete_search_source(TEXT) TO claimius_admin, claimius_disciple_client;

CREATE OR REPLACE FUNCTION claimius.search(
    p_user_id            UUID,
    p_query              TEXT,
    p_object_types       TEXT[] DEFAULT NULL,
    p_required_access    INTEGER DEFAULT 0,
    p_object_ids         UUID[] DEFAULT NULL,
    p_exclude_object_ids UUID[] DEFAULT NULL,
    p_owner_subtree_ids  UUID[] DEFAULT NULL,
    p_parent_id          UUID   DEFAULT NULL,
    p_parent_type        TEXT   DEFAULT NULL,
    p_limit              INTEGER DEFAULT 20,
    p_offset             INTEGER DEFAULT 0
) RETURNS TABLE(
                   object_id           UUID,
                   object_type         TEXT,
                   user_claim_id       UUID,
                   name                TEXT,
                   description         TEXT,
                   link                TEXT,
                   sa_access           INTEGER,
                   scope               JSONB,
                   owner_id            UUID,
                   location_id         UUID,
                   is_direct_grant     BOOLEAN,
                   rank                REAL,
                   total_count         INTEGER
               ) AS $$
#variable_conflict use_column
DECLARE
    v_tsquery        TSQUERY;
    v_has_query      BOOLEAN := FALSE;
    v_include_claim  BOOLEAN := p_object_types IS NULL OR 'claimius.claim' = ANY(p_object_types);
    v_include_others BOOLEAN := p_object_types IS NULL OR EXISTS (
        SELECT 1 FROM unnest(p_object_types) t WHERE t <> 'claimius.claim'
    );
    v_parent_tree    claimius.tree_type;
    v_scope_tree     claimius.tree_type;
    v_scope_type     TEXT;
    v_scope_ids      UUID[];
    v_from_scope     BOOLEAN := FALSE;
    v_from_text      BOOLEAN := FALSE;
    v_hits           claimius.search_hit[] := ARRAY[]::claimius.search_hit[];
BEGIN
    PERFORM claimius.reconcile_if_pending(p_user_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN;
    END IF;

    IF btrim(coalesce(p_query, '')) <> '' THEN
        v_tsquery   := to_tsquery('simple', regexp_replace(websearch_to_tsquery('simple', p_query)::TEXT, '''([^'']+)''', '''\1'':*', 'g'));
        v_has_query := numnode(v_tsquery) > 0;
    END IF;

    IF p_parent_type = 'claimius.location' THEN
        v_parent_tree := 'location'::claimius.tree_type;
    ELSIF p_parent_type IS NOT NULL AND EXISTS (
        SELECT 1 FROM claimius.table_info ti WHERE ti.object_type = p_parent_type AND ti.has_sa_parent_id
    ) THEN
        v_parent_tree := 'parenthood'::claimius.tree_type;
    END IF;

    IF p_owner_subtree_ids IS NOT NULL THEN
        v_scope_tree := 'ownership'::claimius.tree_type;
        v_scope_type := 'claimius.organization';
        v_scope_ids  := p_owner_subtree_ids;
    ELSIF p_parent_id IS NOT NULL AND v_parent_tree IS NOT NULL THEN
        v_scope_tree := v_parent_tree;
        v_scope_type := p_parent_type;
        v_scope_ids  := ARRAY[p_parent_id];
    END IF;

    IF v_scope_tree IS NOT NULL AND v_include_others THEN
        v_from_scope := claimius._search_scope_smaller(p_user_id, p_object_types, v_scope_tree, v_scope_type, v_scope_ids);
    END IF;

    IF v_has_query AND v_include_others AND NOT v_from_scope THEN
        v_from_text := claimius._search_text_smaller(p_user_id, p_object_types, v_tsquery);
    END IF;

    IF v_has_query AND v_include_others THEN
        v_hits := claimius._search_source_hits(p_query, p_object_types, v_scope_ids);
    END IF;

    RETURN QUERY
    WITH scoped AS (
        SELECT DISTINCT ii.descendant_type AS object_type, ii.descendant_id AS object_id
        FROM claimius.inheritance_info ii
        WHERE v_from_scope
          AND ii.ancestor_type = v_scope_type
          AND ii.ancestor_id   = ANY(v_scope_ids)
          AND ii.tree_type     = v_scope_tree
          AND (p_object_types IS NULL OR ii.descendant_type = ANY(p_object_types))
    ),
    pairs AS (
        SELECT uo.*
        FROM scoped s
        JOIN claimius.user_object uo
          ON uo.user_id     = p_user_id
         AND uo.object_type = s.object_type
         AND uo.object_id   = s.object_id
        WHERE v_from_scope
        UNION ALL
        SELECT uo.*
        FROM claimius.object_info mi
        JOIN claimius.user_object uo
          ON uo.user_id     = p_user_id
         AND uo.object_type = mi.object_type
         AND uo.object_id   = mi.object_id
        WHERE v_from_text
          AND mi.search_vector @@ v_tsquery
          AND (p_object_types IS NULL OR mi.object_type = ANY(p_object_types))
        UNION ALL
        SELECT uo.*
        FROM claimius.user_object uo
        WHERE NOT v_from_scope
          AND NOT v_from_text
          AND v_include_others
          AND uo.user_id = p_user_id
          AND (p_object_types IS NULL OR uo.object_type = ANY(p_object_types))
    ),
    objects AS (
        SELECT
            uo.object_id,
            uo.object_type,
            best.user_claim_id,
            oi.sa_name,
            oi.sa_description,
            oi.sa_link,
            uo.sa_access,
            uo.scope,
            oi.sa_owner_id,
            oi.sa_location_id,
            (uo.direct_grant AND best.user_claim_id IS NULL) AS is_direct_grant,
            ((CASE WHEN v_has_query THEN ts_rank(oi.search_vector, v_tsquery) ELSE 0 END)
                + claimius._decayed_usage(uo.used_count, uo.last_used_at))::REAL AS rank
        FROM pairs uo
                 LEFT JOIN LATERAL claimius._best_grant(uo.grants, p_required_access) best ON TRUE
                 JOIN claimius.object_info oi
                      ON oi.object_type = uo.object_type
                     AND oi.object_id   = uo.object_id
        WHERE (uo.sa_access & p_required_access) = p_required_access
          AND (NOT v_has_query OR oi.search_vector @@ v_tsquery)
          AND (best.user_claim_id IS NOT NULL OR uo.direct_grant)
    ),
    sourced AS (
        SELECT
            uo.object_id,
            uo.object_type,
            best.user_claim_id,
            oi.sa_name,
            oi.sa_description,
            oi.sa_link,
            uo.sa_access,
            uo.scope,
            oi.sa_owner_id,
            oi.sa_location_id,
            (uo.direct_grant AND best.user_claim_id IS NULL) AS is_direct_grant,
            (h.score + claimius._decayed_usage(uo.used_count, uo.last_used_at))::REAL AS rank
        FROM unnest(v_hits) h
                 JOIN claimius.user_object uo
                      ON uo.user_id     = p_user_id
                     AND uo.object_type = h.object_type
                     AND uo.object_id   = h.object_id
                 LEFT JOIN LATERAL claimius._best_grant(uo.grants, p_required_access) best ON TRUE
                 LEFT JOIN claimius.object_info oi
                      ON oi.object_type = uo.object_type
                     AND oi.object_id   = uo.object_id
        WHERE (uo.sa_access & p_required_access) = p_required_access
          AND (best.user_claim_id IS NOT NULL OR uo.direct_grant)
          AND (v_scope_tree IS NULL OR EXISTS (
              SELECT 1 FROM claimius.inheritance_info ii
              WHERE ii.descendant_type = uo.object_type
                AND ii.descendant_id   = uo.object_id
                AND ii.tree_type       = v_scope_tree
                AND ii.ancestor_type   = v_scope_type
                AND ii.ancestor_id     = ANY(v_scope_ids)
          ))
    ),
    claims AS (
        SELECT
            c.id,
            'claimius.claim'::TEXT,
            uc.id,
            c.name,
            c.description,
            NULL::TEXT,
            c.sa_access,
            NULL::JSONB,
            c.sa_owner_id,
            NULL::UUID,
            TRUE,
            (CASE WHEN v_has_query
                  THEN ts_rank(to_tsvector('simple', coalesce(c.name, '') || ' ' || coalesce(c.description, '')), v_tsquery)
                  ELSE 0 END)::REAL
        FROM claimius.claim c
                 JOIN claimius.user_claim uc ON uc.claim_id = c.id
            AND uc.user_id = p_user_id
            AND uc.sa_deleted_at IS NULL
            AND (uc.starts_at IS NULL OR uc.starts_at <= now())
            AND (uc.ends_at IS NULL OR uc.ends_at > now())
        WHERE v_include_claim
          AND v_scope_tree IS NULL
          AND c.sa_deleted_at IS NULL
          AND (c.sa_access & p_required_access) = p_required_access
          AND (NOT v_has_query OR to_tsvector('simple', coalesce(c.name, '') || ' ' || coalesce(c.description, '')) @@ v_tsquery)
    ),
    combined AS (
        SELECT * FROM objects
        UNION ALL
        SELECT * FROM sourced
        UNION ALL
        SELECT * FROM claims
    ),
    kept AS (
        SELECT DISTINCT ON (cb.object_type, cb.object_id) cb.*
        FROM combined cb
        WHERE (p_object_ids IS NULL OR cb.object_id = ANY(p_object_ids))
          AND (p_exclude_object_ids IS NULL OR NOT (cb.object_id = ANY(p_exclude_object_ids)))
          AND (v_from_scope OR p_owner_subtree_ids IS NULL OR cb.object_type = 'claimius.claim' OR EXISTS (
              SELECT 1 FROM claimius.inheritance_info ii
              WHERE ii.descendant_type = cb.object_type
                AND ii.descendant_id   = cb.object_id
                AND ii.tree_type       = 'ownership'
                AND ii.ancestor_type   = 'claimius.organization'
                AND ii.ancestor_id     = ANY(p_owner_subtree_ids)
          ))
          AND (p_parent_id IS NULL OR v_parent_tree IS NULL OR (v_from_scope AND p_owner_subtree_ids IS NULL) OR EXISTS (
              SELECT 1 FROM claimius.inheritance_info ii
              WHERE ii.descendant_type = cb.object_type
                AND ii.descendant_id   = cb.object_id
                AND ii.tree_type       = v_parent_tree
                AND ii.ancestor_type   = p_parent_type
                AND ii.ancestor_id     = p_parent_id
          ))
        ORDER BY cb.object_type, cb.object_id, cb.rank DESC
    )
    SELECT k.object_id,
           k.object_type,
           k.user_claim_id,
           k.sa_name,
           k.sa_description,
           k.sa_link,
           k.sa_access,
           k.scope,
           k.sa_owner_id,
           k.sa_location_id,
           k.is_direct_grant,
           k.rank,
           COUNT(*) OVER ()::INTEGER
    FROM kept k
    ORDER BY k.rank DESC, k.object_id ASC
    LIMIT p_limit OFFSET p_offset;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.search(UUID, TEXT, TEXT[], INTEGER, UUID[], UUID[], UUID[], UUID, TEXT, INTEGER, INTEGER) IS 'Search over accessible objects. An empty query lists every accessible object in scope, ranked by the reader''s decayed usage. A query matches object_info.search_vector and the registered search sources, ranked by text match or source score plus decayed usage. With an owner subtree or a parent the read starts from the smaller of the reader''s pairs and the scope''s closure rows, chosen by _search_scope_smaller, and a query without one from the query''s postings in idx_object_info_search when _search_text_smaller estimates them fewer than the reader''s pairs. Includes claimius.claim rows the user holds, skipped when an owner subtree, or a parent whose type has a tree, is set. total_count carries the un-capped match count. Rows tie-break on object_id so offset pagination tiles without overlap or skip.';

GRANT EXECUTE ON FUNCTION claimius.search(UUID, TEXT, TEXT[], INTEGER, INTEGER, INTEGER) TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;
GRANT EXECUTE ON FUNCTION claimius.search(UUID, TEXT, TEXT[], INTEGER, UUID[], UUID[], UUID[], UUID, TEXT, INTEGER, INTEGER) TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.touch_object_usage(
    p_user_ids      UUID[],
    p_object_types  TEXT[],
    p_object_ids    UUID[],
    p_counts        BIGINT[]
) RETURNS INTEGER AS $$
DECLARE
    v_touched   INTEGER;
BEGIN
    WITH used AS MATERIALIZED (
        SELECT u.user_id, u.object_type, u.object_id, sum(u.n) AS n
        FROM unnest(p_user_ids, p_object_types, p_object_ids, p_counts) AS u(user_id, object_type, object_id, n)
        WHERE u.user_id IS NOT NULL
          AND u.object_type IS NOT NULL
          AND u.object_id IS NOT NULL
          AND u.n > 0
        GROUP BY u.user_id, u.object_type, u.object_id
    ),
    touched AS (
        INSERT INTO claimius.usage_diff (user_id, object_type, object_id, used_count)
        SELECT used.user_id, used.object_type, used.object_id, used.n
        FROM used
        WHERE EXISTS (
            SELECT 1 FROM claimius.user_object uo
            WHERE uo.user_id = used.user_id
              AND uo.object_type = used.object_type
              AND uo.object_id = used.object_id)
        RETURNING user_id
    ),
    moved AS (
        UPDATE claimius.user_activity a
        SET last_used_at = now()
        WHERE a.user_id IN (
            SELECT x.user_id
            FROM claimius.user_activity x
            WHERE x.user_id IN (SELECT DISTINCT used.user_id FROM used)
            FOR NO KEY UPDATE SKIP LOCKED)
        RETURNING a.user_id
    ),
    active AS (
        INSERT INTO claimius.user_activity (user_id, last_used_at)
        SELECT DISTINCT used.user_id, now()
        FROM used
        WHERE NOT EXISTS (
            SELECT 1 FROM claimius.user_activity x
            WHERE x.user_id = used.user_id)
        ORDER BY used.user_id
        ON CONFLICT (user_id) DO NOTHING
        RETURNING user_id
    )
    SELECT count(*) INTO v_touched FROM touched;

    RETURN v_touched;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.touch_object_usage(UUID[], TEXT[], UUID[], BIGINT[]) IS 'Records counted checks as usage_diff rows, folded into user_object.used_count and last_used_at by the user''s next listing, per (user, type, object) row of the arrays, skipping pairs not settled and locking no pair, and moves each counted user''s user_activity, skipping a row a read holds for its cursor so the flush never waits. Local, never synced. Returns the pairs touched.';

GRANT EXECUTE ON FUNCTION claimius.touch_object_usage(UUID[], TEXT[], UUID[], BIGINT[]) TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

DROP FUNCTION IF EXISTS claimius.create_claim(UUID, TEXT, TEXT, INTEGER, UUID, UUID, UUID, BOOLEAN, BOOLEAN, claimius.claim_type);
DROP FUNCTION IF EXISTS claimius.create_claim(UUID, TEXT, TEXT, INTEGER, UUID, UUID, UUID, BOOLEAN, claimius.claim_type);

DROP FUNCTION IF EXISTS claimius.create_claim(text,text,integer,uuid,uuid,uuid,boolean,claimius.claim_type);
DROP FUNCTION IF EXISTS claimius.insert_claim(text,text,integer,uuid,uuid,uuid,boolean,claimius.claim_type);
CREATE OR REPLACE FUNCTION claimius._check_claim_options(
    p_options JSONB
) RETURNS JSONB AS $$
DECLARE
    v_code JSONB := p_options -> 'samk';
BEGIN
    IF p_options IS NULL OR p_options = '{}'::JSONB THEN
        RETURN NULL;
    END IF;
    IF jsonb_typeof(p_options) <> 'object'
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_options) k WHERE k <> 'samk') THEN
        RAISE EXCEPTION 'claim options refused: an object whose only key is samk' USING ERRCODE = '22023';
    END IF;
    IF jsonb_typeof(v_code) <> 'object'
       OR coalesce(v_code ->> 'hash', '') !~ '^[0-9a-f]{64}$'
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_code) k WHERE k NOT IN ('hash', 'query', 'header', 'cookie'))
       OR EXISTS (SELECT 1 FROM jsonb_each(v_code) e WHERE e.key IN ('query', 'header', 'cookie') AND jsonb_typeof(e.value) <> 'boolean')
       OR NOT (coalesce((v_code ->> 'query')::BOOLEAN, FALSE) OR coalesce((v_code ->> 'header')::BOOLEAN, FALSE) OR coalesce((v_code ->> 'cookie')::BOOLEAN, FALSE)) THEN
        RAISE EXCEPTION 'claim options refused: samk is {"hash": <64 hex>, "query": bool, "header": bool, "cookie": bool} with at least one carrier true' USING ERRCODE = '22023';
    END IF;
    RETURN p_options;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

COMMENT ON FUNCTION claimius._check_claim_options(JSONB) IS 'The shape of user_claim.options: NULL or {} clears it; otherwise an object whose only key is samk, {"hash": the hex SHA-256 of the code value, "query": bool, "header": bool, "cookie": bool} with at least one carrier true. The value is hashed in Go, shared.ClaimOptions, before the call, and never reaches the table. Returns the options to store. Raises 22023 otherwise.';

GRANT EXECUTE ON FUNCTION claimius._check_claim_options(JSONB)
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius.insert_claim(TEXT, TEXT, INTEGER, UUID, UUID, UUID, BOOLEAN, claimius.claim_type, INTEGER, JSONB);
CREATE OR REPLACE FUNCTION claimius.insert_claim(
    p_name              TEXT,
    p_description       TEXT,
    p_sa_access         INTEGER,
    p_sa_owner_id       UUID,
    p_sa_root_id        UUID,
    p_sa_created_by     UUID,
    p_inherits          BOOLEAN DEFAULT TRUE,
    p_type              claimius.claim_type DEFAULT 'user',
    p_level             INTEGER DEFAULT 0
) RETURNS JSONB AS $$
DECLARE
    v_row    claimius.claim;
    v_access INTEGER := p_sa_access;
BEGIN
    IF coalesce(v_access, 0) & ~16 = 0 THEN
        RAISE EXCEPTION 'claim mask % carries no bit besides deny', v_access USING ERRCODE = '22023';
    END IF;

    IF (v_access & 16) = 0 THEN
        IF (v_access & 1) = 1 THEN
            v_access := v_access | 14;
        END IF;
        IF (v_access & 2) = 2 THEN
            v_access := v_access | 12;
        END IF;
        IF (v_access & 8) = 8 THEN
            v_access := v_access | 4;
        END IF;
    END IF;

    INSERT INTO claimius.claim (
        name, description, sa_access, inherits, type,
        sa_owner_id, sa_root_id, sa_created_by, level
    ) VALUES (
                 p_name, p_description, v_access, p_inherits, p_type,
                 p_sa_owner_id, p_sa_root_id, p_sa_created_by, coalesce(p_level, 0)
             ) RETURNING * INTO v_row;
    RETURN jsonb_build_object('claim', to_jsonb(v_row));
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.insert_claim(p_name text, p_description text, p_sa_access integer, p_sa_owner_id uuid, p_sa_root_id uuid, p_sa_created_by uuid, p_inherits boolean, p_type claimius.claim_type, p_level integer) IS 'Creates a new claim. p_sa_access is a bitwise mask: 0x01 owner, 0x02 write, 0x04 read, 0x08 execute, 0x10 deny, 0x20 member. On grant claims with the deny bit unset owner implies write+read+execute, write implies read+execute, execute implies read. Member bit 0x20 stands alone. Deny claims store the supplied bits verbatim so callers can deny any subset of read, write, execute, owner. A mask with no bit besides deny is refused with SQLSTATE 22023.';

GRANT EXECUTE ON FUNCTION claimius.insert_claim(p_name text, p_description text, p_sa_access integer, p_sa_owner_id uuid, p_sa_root_id uuid, p_sa_created_by uuid, p_inherits boolean, p_type claimius.claim_type, p_level integer)
    TO claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.update_claim(UUID, TEXT, TEXT, INTEGER, BOOLEAN, BOOLEAN);
DROP FUNCTION IF EXISTS claimius.update_claim(UUID, TEXT, TEXT, INTEGER, BOOLEAN);
DROP FUNCTION IF EXISTS claimius.update_claim(uuid,text,text,integer,boolean);

DROP FUNCTION IF EXISTS claimius.update_claim(UUID, TEXT, TEXT, INTEGER, BOOLEAN, INTEGER);
DROP FUNCTION IF EXISTS claimius.update_claim(UUID, TEXT, TEXT, INTEGER, BOOLEAN, INTEGER, claimius.claim_type);
DROP FUNCTION IF EXISTS claimius.update_claim(UUID, TEXT, TEXT, INTEGER, BOOLEAN, INTEGER, claimius.claim_type, UUID, JSONB);

CREATE OR REPLACE FUNCTION claimius.update_claim(
    p_claim_id          UUID,
    p_name              TEXT DEFAULT NULL,
    p_description       TEXT DEFAULT NULL,
    p_sa_access         INTEGER DEFAULT NULL,
    p_inherits          BOOLEAN DEFAULT NULL,
    p_level             INTEGER DEFAULT NULL,
    p_type              claimius.claim_type DEFAULT NULL,
    p_actor_user_claim_id UUID DEFAULT NULL
) RETURNS JSONB AS $$
DECLARE
    v_row    claimius.claim;
    v_access INTEGER := p_sa_access;
BEGIN
    IF v_access IS NOT NULL AND v_access <> 0 AND v_access & ~16 = 0 THEN
        RAISE EXCEPTION 'claim mask % carries no bit besides deny', v_access USING ERRCODE = '22023';
    END IF;

    IF v_access IS NOT NULL AND (v_access & 16) = 0 THEN
        IF (v_access & 1) = 1 THEN
            v_access := v_access | 14;
        END IF;
        IF (v_access & 2) = 2 THEN
            v_access := v_access | 12;
        END IF;
        IF (v_access & 8) = 8 THEN
            v_access := v_access | 4;
        END IF;
    END IF;

    PERFORM set_config('claimius.actor', coalesce(p_actor_user_claim_id::TEXT, ''), TRUE);
    UPDATE claimius.claim SET
                              name        = coalesce(NULLIF(p_name, ''), name),
                              description = coalesce(p_description, description),
                              sa_access   = coalesce(NULLIF(v_access, 0), sa_access),
                              inherits    = coalesce(p_inherits, inherits),
                              level       = coalesce(p_level, level)
                              , type        = coalesce(p_type, type)
    WHERE id = p_claim_id
    RETURNING * INTO v_row;
    PERFORM set_config('claimius.actor', '', TRUE);
    RETURN jsonb_build_object('claim', to_jsonb(v_row));
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.update_claim(p_claim_id uuid, p_name text, p_description text, p_sa_access integer, p_inherits boolean, p_level integer, p_type claimius.claim_type, p_actor_user_claim_id uuid) IS 'Patches selected fields on a claim, type included. p_sa_access is expanded on grant claims so owner implies write+read+execute, write implies read+execute, execute implies read. Member bit 0x20 stands alone. Deny claims keep the supplied bits verbatim. Empty p_name and zero p_sa_access are treated as preserve so PATCH callers that send only one field do not wipe the others. A mask with no bit besides deny is refused with SQLSTATE 22023.';

GRANT EXECUTE ON FUNCTION claimius.update_claim(p_claim_id uuid, p_name text, p_description text, p_sa_access integer, p_inherits boolean, p_level integer, p_type claimius.claim_type, p_actor_user_claim_id uuid)
    TO claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.remove_claim(UUID, UUID);

DROP FUNCTION IF EXISTS claimius.remove_claim(uuid,uuid);
CREATE OR REPLACE FUNCTION claimius.delete_claim(
    p_claim_id   UUID,
    p_deleted_by UUID
) RETURNS SETOF claimius.claim AS $$
BEGIN
    UPDATE claimius.claim_object
       SET sa_deleted_at = now()
     WHERE object_type   = 'claimius.claim'
       AND object_id     = p_claim_id
       AND sa_deleted_at IS NULL;

    UPDATE claimius.user_claim SET sa_deleted_at = now() WHERE claim_id = p_claim_id AND sa_deleted_at IS NULL;
    UPDATE claimius.claim_object SET sa_deleted_at = now() WHERE claim_id = p_claim_id AND sa_deleted_at IS NULL;
    RETURN QUERY
    UPDATE claimius.claim SET sa_deleted_at = now()
    WHERE id = p_claim_id AND sa_deleted_at IS NULL
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.delete_claim(p_claim_id uuid, p_deleted_by uuid) IS 'Soft deletes a claim, its user_claim, its claim_object, and any inbound composition links pointing at it. Returns the deleted claim row.';

GRANT EXECUTE ON FUNCTION claimius.delete_claim(p_claim_id uuid, p_deleted_by uuid)
    TO claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.assign_claim_user(uuid,uuid,uuid,uuid,text,timestamp with time zone,timestamp with time zone);
DROP FUNCTION IF EXISTS claimius.insert_user_claim(UUID, UUID, UUID, UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ);
CREATE OR REPLACE FUNCTION claimius.insert_user_claim(
    p_claim_id      UUID,
    p_user_id       UUID,
    p_sa_owner_id   UUID,
    p_sa_created_by UUID,
    p_reason        TEXT DEFAULT NULL,
    p_starts_at     TIMESTAMPTZ DEFAULT NULL,
    p_ends_at       TIMESTAMPTZ DEFAULT NULL,
    p_options       JSONB DEFAULT NULL
) RETURNS JSONB AS $$
DECLARE
    v_row claimius.user_claim;
BEGIN
    IF p_options IS NOT NULL AND p_options <> '{}'::JSONB AND p_user_id IS DISTINCT FROM claimius.anonymous_user_id() THEN
        RAISE EXCEPTION 'grant options refused: options are accepted only on a grant of the anonymous user' USING ERRCODE = '22023';
    END IF;
    INSERT INTO claimius.user_claim (
        claim_id, user_id, reason, starts_at, ends_at,
        sa_owner_id, sa_created_by, options
    ) VALUES (
                 p_claim_id, p_user_id, p_reason, p_starts_at, p_ends_at,
                 p_sa_owner_id, p_sa_created_by, claimius._check_claim_options(p_options)
             ) RETURNING * INTO v_row;
    RETURN jsonb_build_object('user_claim', to_jsonb(v_row));
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.insert_user_claim(p_claim_id uuid, p_user_id uuid, p_sa_owner_id uuid, p_sa_created_by uuid, p_reason text, p_starts_at timestamp with time zone, p_ends_at timestamp with time zone, p_options jsonb) IS 'Grants a claim to a user. A grant to the anonymous user, anonymous_user_id(), is the public grant of the claim, valid between p_starts_at and p_ends_at and behind the code p_options.samk names when it names one; p_options is checked by _check_claim_options and refused with 22023 on any other user.';

GRANT EXECUTE ON FUNCTION claimius.insert_user_claim(p_claim_id uuid, p_user_id uuid, p_sa_owner_id uuid, p_sa_created_by uuid, p_reason text, p_starts_at timestamp with time zone, p_ends_at timestamp with time zone, p_options jsonb)
    TO claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.update_claim_user(uuid,text,timestamp with time zone,timestamp with time zone);
DROP FUNCTION IF EXISTS claimius.update_user_claim(UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ);
CREATE OR REPLACE FUNCTION claimius.update_user_claim(
    p_user_claim_id UUID,
    p_reason        TEXT DEFAULT NULL,
    p_starts_at     TIMESTAMPTZ DEFAULT NULL,
    p_ends_at       TIMESTAMPTZ DEFAULT NULL,
    p_options       JSONB DEFAULT NULL
) RETURNS JSONB AS $$
DECLARE
    v_row claimius.user_claim;
BEGIN
    IF p_options IS NOT NULL AND p_options <> '{}'::JSONB AND NOT EXISTS (
        SELECT 1 FROM claimius.user_claim uc WHERE uc.id = p_user_claim_id AND uc.user_id = claimius.anonymous_user_id()) THEN
        RAISE EXCEPTION 'grant options refused: options are accepted only on a grant of the anonymous user' USING ERRCODE = '22023';
    END IF;
    UPDATE claimius.user_claim SET
                                   reason = coalesce(p_reason, reason),
                                   starts_at = coalesce(p_starts_at, starts_at),
                                   ends_at = coalesce(p_ends_at, ends_at),
                                   options = CASE WHEN p_options IS NULL THEN options ELSE claimius._check_claim_options(p_options) END
    WHERE id = p_user_claim_id
    RETURNING * INTO v_row;
    RETURN jsonb_build_object('user_claim', to_jsonb(v_row));
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.update_user_claim(p_user_claim_id uuid, p_reason text, p_starts_at timestamp with time zone, p_ends_at timestamp with time zone, p_options jsonb) IS 'Patches selected fields on a user_claim. A NULL p_options preserves options and {} clears them; any other value is checked by _check_claim_options and refused with 22023 unless the grant is the anonymous user''s.';

GRANT EXECUTE ON FUNCTION claimius.update_user_claim(p_user_claim_id uuid, p_reason text, p_starts_at timestamp with time zone, p_ends_at timestamp with time zone, p_options jsonb)
    TO claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.remove_user_claim(UUID, UUID);

DROP FUNCTION IF EXISTS claimius.remove_user_claim(uuid,uuid);
CREATE OR REPLACE FUNCTION claimius.delete_user_claim(
    p_user_claim_id UUID,
    p_deleted_by    UUID
) RETURNS SETOF claimius.user_claim AS $$
BEGIN
    RETURN QUERY
    UPDATE claimius.user_claim SET sa_deleted_at = now()
    WHERE id = p_user_claim_id AND sa_deleted_at IS NULL
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.delete_user_claim(p_user_claim_id uuid, p_deleted_by uuid) IS 'Soft deletes a user_claim row. Returns the deleted user_claim row.';

GRANT EXECUTE ON FUNCTION claimius.delete_user_claim(p_user_claim_id uuid, p_deleted_by uuid)
    TO claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.assign_claim_object(UUID, UUID, UUID, TEXT, UUID, UUID, UUID, INTEGER, BOOLEAN, TEXT, UUID, TEXT);

DROP FUNCTION IF EXISTS claimius.assign_claim_object(uuid,uuid,uuid,uuid,uuid,text,integer,boolean,text,uuid,jsonb);
CREATE OR REPLACE FUNCTION claimius.insert_claim_object(
    p_claim_id      UUID,
    p_sa_owner_id   UUID,
    p_sa_root_id    UUID,
    p_sa_created_by UUID,
    p_object_id     UUID DEFAULT NULL,
    p_object_type   TEXT DEFAULT NULL,
    p_sa_access     INTEGER DEFAULT NULL,
    p_inherits      BOOLEAN DEFAULT TRUE,
    p_reason        TEXT DEFAULT NULL,
    p_ref_id        UUID DEFAULT NULL,
    p_scope         JSONB DEFAULT NULL
) RETURNS JSONB AS $$
DECLARE
    v_row claimius.claim_object;
BEGIN
    INSERT INTO claimius.claim_object (
        claim_id, object_id, object_type, reason, scope,
        sa_access, inherits, ref_id, sa_owner_id, sa_root_id, sa_created_by
    ) VALUES (
                 p_claim_id, p_object_id, p_object_type, p_reason, p_scope,
                 p_sa_access, p_inherits, p_ref_id, p_sa_owner_id, p_sa_root_id, p_sa_created_by
             ) RETURNING * INTO v_row;
    RETURN jsonb_build_object('claim_object', to_jsonb(v_row));
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.insert_claim_object(p_claim_id uuid, p_sa_owner_id uuid, p_sa_root_id uuid, p_sa_created_by uuid, p_object_id uuid, p_object_type text, p_sa_access integer, p_inherits boolean, p_reason text, p_ref_id uuid, p_scope jsonb) IS 'Binds a claim. With (object_type, object_id) p_scope keys are field names; without them p_scope keys are custom. p_sa_access is a bitwise mask.';

GRANT EXECUTE ON FUNCTION claimius.insert_claim_object(p_claim_id uuid, p_sa_owner_id uuid, p_sa_root_id uuid, p_sa_created_by uuid, p_object_id uuid, p_object_type text, p_sa_access integer, p_inherits boolean, p_reason text, p_ref_id uuid, p_scope jsonb)
    TO claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.update_claim_object(UUID, TEXT, BOOLEAN);

CREATE OR REPLACE FUNCTION claimius.update_claim_object(
    p_claim_object_id UUID,
    p_reason        TEXT DEFAULT NULL,
    p_inherits      BOOLEAN DEFAULT NULL,
    p_sa_access     INTEGER DEFAULT NULL,
    p_scope         JSONB DEFAULT NULL
) RETURNS JSONB AS $$
DECLARE
    v_row claimius.claim_object;
BEGIN
    UPDATE claimius.claim_object SET
                                     reason    = coalesce(p_reason, reason),
                                     inherits  = coalesce(p_inherits, inherits),
                                     sa_access = coalesce(p_sa_access, sa_access),
                                     scope     = coalesce(p_scope, scope)
    WHERE id = p_claim_object_id
    RETURNING * INTO v_row;
    RETURN jsonb_build_object('claim_object', to_jsonb(v_row));
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.update_claim_object(p_claim_object_id uuid, p_reason text, p_inherits boolean, p_sa_access integer, p_scope jsonb) IS 'Patches selected fields on a claim_object.';

GRANT EXECUTE ON FUNCTION claimius.update_claim_object(p_claim_object_id uuid, p_reason text, p_inherits boolean, p_sa_access integer, p_scope jsonb)
    TO claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.remove_claim_object(UUID, UUID);

DROP FUNCTION IF EXISTS claimius.remove_claim_object(uuid,uuid);
CREATE OR REPLACE FUNCTION claimius.delete_claim_object(
    p_claim_object_id UUID,
    p_deleted_by      UUID
) RETURNS SETOF claimius.claim_object AS $$
BEGIN
    RETURN QUERY
    UPDATE claimius.claim_object SET sa_deleted_at = now()
    WHERE id = p_claim_object_id AND sa_deleted_at IS NULL
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.delete_claim_object(p_claim_object_id uuid, p_deleted_by uuid) IS 'Soft deletes a claim_object row. Returns the deleted claim_object row.';

GRANT EXECUTE ON FUNCTION claimius.delete_claim_object(p_claim_object_id uuid, p_deleted_by uuid)
    TO claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.merge_user(uuid, uuid, uuid);

CREATE OR REPLACE FUNCTION claimius.migrate_root(
    p_object_type   TEXT,
    p_object_id     UUID,
    p_new_root_id   UUID
) RETURNS VOID AS $$
DECLARE
    v_parts   TEXT[] := claimius.split_object_type(p_object_type);
    v_parent  TEXT := CASE WHEN p_object_type = 'claimius.organization' THEN 'sa_owner_id' ELSE 'sa_parent_id' END;
    v_old_root UUID;
    v_is_root BOOLEAN;
    v_moved   UUID[];
    v_table   RECORD;
BEGIN
    EXECUTE format('SELECT sa_root_id FROM %I.%I WHERE id = $1 AND sa_deleted_at IS NULL', v_parts[1], v_parts[2])
        INTO v_old_root USING p_object_id;
    IF v_old_root IS NULL THEN
        RAISE EXCEPTION 'migrate_root: % % not found', p_object_type, p_object_id USING ERRCODE = '22023';
    END IF;

    EXECUTE format('SELECT %1$I = id AND sa_root_id = id FROM %2$I.%3$I WHERE id = $1 AND sa_deleted_at IS NULL', v_parent, v_parts[1], v_parts[2])
        INTO v_is_root USING p_new_root_id;
    IF v_is_root IS NOT TRUE THEN
        RAISE EXCEPTION 'migrate_root: % is not a live root of %', p_new_root_id, p_object_type USING ERRCODE = '22023';
    END IF;

    EXECUTE format('
        WITH RECURSIVE subtree AS (
            SELECT id FROM %1$I.%2$I WHERE id = $1
            UNION
            SELECT t.id FROM %1$I.%2$I t JOIN subtree s ON t.%3$I = s.id
            WHERE t.id <> t.%3$I
        )
        SELECT array_agg(id) FROM subtree', v_parts[1], v_parts[2], v_parent)
        INTO v_moved USING p_object_id;
    IF p_new_root_id = ANY(v_moved) THEN
        RAISE EXCEPTION 'migrate_root: % lies inside the subtree of %', p_new_root_id, p_object_id USING ERRCODE = '22023';
    END IF;

    PERFORM set_config('claimius.migrating_root', 'on', TRUE);

    EXECUTE format('
        UPDATE %1$I.%2$I
        SET sa_root_id = $2,
            %3$I = CASE WHEN id = $3 THEN $2 ELSE %3$I END
        WHERE id = ANY($1)', v_parts[1], v_parts[2], v_parent)
        USING v_moved, p_new_root_id, p_object_id;

    IF p_object_type = 'claimius.organization' THEN
        FOR v_table IN
            SELECT ti.schema_name, ti.table_name
            FROM claimius.table_info ti
            WHERE ti.has_sa_owner_id
              AND ti.has_sa_root_id
              AND NOT ti.has_sa_parent_id
              AND ti.object_type <> 'claimius.organization'
        LOOP
            EXECUTE format('UPDATE %I.%I SET sa_root_id = $1 WHERE sa_owner_id = ANY($2) AND sa_root_id = $3', v_table.schema_name, v_table.table_name)
                USING p_new_root_id, v_moved, v_old_root;
        END LOOP;
    END IF;

    PERFORM set_config('claimius.migrating_root', 'off', TRUE);
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.migrate_root(p_object_type text, p_object_id uuid, p_new_root_id uuid) IS 'Admin function: hangs an object with its subtree under a root of another tree, walking organizations through sa_owner_id, moving the closure incrementally, rerooting the owned rows without parenthood and raising the areas it moves. Use only when absolutely required.';

GRANT EXECUTE ON FUNCTION claimius.migrate_root(p_object_type text, p_object_id uuid, p_new_root_id uuid)
    TO claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.init_claimius_tables(text[]);
CREATE OR REPLACE FUNCTION claimius.upsert_table_info(
    VARIADIC p_object_types TEXT[]
) RETURNS VOID AS $$
DECLARE
    v_object_type   TEXT;
BEGIN
    FOREACH v_object_type IN ARRAY p_object_types LOOP
            IF position('.' IN v_object_type) = 0 THEN
                RAISE EXCEPTION 'object type % is not schema qualified', v_object_type;
            END IF;
            PERFORM claimius._register_table_info(v_object_type, FALSE);
            PERFORM claimius._attach_calc_trigger(v_object_type);
            PERFORM claimius._attach_self_root_trigger(v_object_type);
            RAISE NOTICE 'Registered table %', v_object_type;
        END LOOP;

    PERFORM set_config('claimius.replay_mode', 'true', TRUE);
    BEGIN
        FOREACH v_object_type IN ARRAY p_object_types LOOP
                PERFORM claimius._bulk_seed_user_object(v_object_type);
                RAISE NOTICE 'Seeded user_object for %', v_object_type;
            END LOOP;
    END;
    PERFORM set_config('claimius.replay_mode', 'false', TRUE);
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.upsert_table_info(VARIADIC p_object_types text[]) IS 'Registers the named external tables: validates their sa_ columns, attaches the calc and self root triggers and seeds their object_info and user_object rows. Idempotent. Called by implementer migrations.';

GRANT EXECUTE ON FUNCTION claimius.upsert_table_info(VARIADIC p_object_types text[])
    TO claimius_disciple_client;

CREATE OR REPLACE FUNCTION claimius.delete_table_info(
    VARIADIC p_object_types TEXT[]
) RETURNS VOID AS $$
DECLARE
    v_object_type   TEXT;
BEGIN
    FOREACH v_object_type IN ARRAY p_object_types LOOP
            IF NOT EXISTS (
                SELECT 1 FROM claimius.table_info
                WHERE object_type = v_object_type AND NOT is_internal
            ) THEN
                RAISE EXCEPTION 'object type % is not a registered external table', v_object_type;
            END IF;
            PERFORM claimius._detach_calc_trigger(v_object_type);
            PERFORM claimius._detach_self_root_trigger(v_object_type);
            DELETE FROM claimius.table_info WHERE object_type = v_object_type;
            DELETE FROM claimius.inheritance_info
             WHERE ancestor_type = v_object_type
                OR descendant_type = v_object_type;
            DELETE FROM claimius.user_object WHERE object_type = v_object_type;
            DELETE FROM claimius.object_info WHERE object_type = v_object_type;
            RAISE NOTICE 'Deregistered table %', v_object_type;
        END LOOP;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.delete_table_info(VARIADIC p_object_types text[]) IS 'Deregisters the named external tables: detaches their triggers and deletes their table_info, inheritance_info, user_object and object_info rows. Raises on a table that is not registered. Called by implementer migrations when a table leaves claimius.';

GRANT EXECUTE ON FUNCTION claimius.delete_table_info(VARIADIC p_object_types text[])
    TO claimius_disciple_client;


CREATE OR REPLACE FUNCTION claimius._bulk_seed_user_object(p_object_type TEXT)
    RETURNS VOID AS $$
DECLARE
    v_schema TEXT;
    v_table TEXT;
    v_parts TEXT[];
    v_user RECORD;
    v_at INTEGER;
    v_sql TEXT;
    v_ids UUID[];
BEGIN
    v_parts := claimius.split_object_type(p_object_type);
    v_schema := v_parts[1];
    v_table := v_parts[2];

    EXECUTE format('SELECT ARRAY(SELECT r.id FROM %I.%I r)', v_schema, v_table) INTO v_ids;
    PERFORM claimius._write_object_info(p_object_type, v_ids);

    v_sql := format(
            'SELECT a.user_id, array_agg(r.id ORDER BY r.id) AS object_ids FROM %I.%I r CROSS JOIN LATERAL claimius._affected_users_for_object(%L, r.id) a WHERE r.sa_deleted_at IS NULL GROUP BY a.user_id',
            v_schema, v_table, p_object_type);
    FOR v_user IN EXECUTE v_sql LOOP
        FOR v_at IN 1 .. cardinality(v_user.object_ids) BY 1000 LOOP
            PERFORM claimius.recompute_user_object(v_user.user_id, array_fill(p_object_type, ARRAY[cardinality(v_user.object_ids[v_at : v_at + 999])]), v_user.object_ids[v_at : v_at + 999]);
        END LOOP;
    END LOOP;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius._bulk_seed_user_object(p_object_type text) IS 'Seeds object_info and user_object for an existing table at registration time.';

GRANT EXECUTE ON FUNCTION claimius._bulk_seed_user_object(p_object_type text)
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.recompute_state()
    RETURNS VOID AS $$
DECLARE
    v_root    UUID;
    v_table   RECORD;
    v_sql     TEXT;
    v_id      UUID;
BEGIN
    PERFORM set_config('claimius.replay_mode', 'true', TRUE);
    BEGIN
        FOR v_root IN
            SELECT id FROM claimius.organization
            WHERE sa_owner_id = id AND sa_deleted_at IS NULL
            LOOP
                PERFORM claimius.build_ownership_tree(v_root);
            END LOOP;

        FOR v_root IN
            SELECT id FROM claimius.location
            WHERE sa_parent_id = id AND sa_deleted_at IS NULL
            LOOP
                PERFORM claimius.build_location_tree(v_root);
            END LOOP;

        FOR v_table IN
            SELECT object_type, schema_name, table_name
            FROM claimius.table_info
            WHERE has_sa_parent_id
              AND has_sa_root_id
              AND object_type NOT IN ('claimius.organization', 'claimius.location')
            LOOP
                v_sql := format(
                        'SELECT id FROM %I.%I WHERE sa_parent_id = id AND sa_deleted_at IS NULL',
                        v_table.schema_name, v_table.table_name
                         );
                FOR v_id IN EXECUTE v_sql LOOP
                        PERFORM claimius.build_parenthood_tree(v_table.object_type, v_id);
                    END LOOP;
            END LOOP;

        FOR v_table IN
            SELECT ti.object_type
            FROM claimius.table_info ti
            WHERE ti.has_sa_deleted_at
              AND EXISTS (
                SELECT 1 FROM claimius.claim_object co
                WHERE co.object_type = ti.object_type
                  AND co.sa_deleted_at IS NULL
            )
            LOOP
                PERFORM claimius._bulk_seed_user_object(v_table.object_type);
            END LOOP;
    END;
    PERFORM set_config('claimius.replay_mode', 'false', TRUE);
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.recompute_state() IS 'Rebuilds inheritance_info and user_object for every registered table from live data. Idempotent. Run after bulk writes that bypassed calc triggers.';

GRANT EXECUTE ON FUNCTION claimius.recompute_state()
    TO claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.init_claimius_internal();
CREATE OR REPLACE FUNCTION claimius.upsert_internal_table_info()
    RETURNS VOID AS $$
DECLARE
    v_internal_tables TEXT[] := ARRAY[
        'claimius.samna_user',
        'claimius.samna_client',
        'claimius.samna_secret',
        'claimius.organization',
        'claimius.location',
        'claimius.claim',
        'claimius.user_claim',
        'claimius.claim_object',
        'claimius.audit',
        'claimius.object_field',
        'claimius.user_field',
        'claimius.user_relation',
        'claimius.user_identity',
        'claimius.app_cost'
        ];
    v_t TEXT;
BEGIN
    FOREACH v_t IN ARRAY v_internal_tables LOOP
            PERFORM claimius._register_table_info(v_t, TRUE);
        END LOOP;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.upsert_internal_table_info() IS 'Registers internal claimius.* tables in table_info. Called once at schema bootstrap.';

GRANT EXECUTE ON FUNCTION claimius.upsert_internal_table_info()
    TO claimius_disciple_client;

CREATE OR REPLACE FUNCTION claimius._restamp_created_by()
    RETURNS INTEGER AS $$
DECLARE
    v_table   RECORD;
    v_count   INTEGER;
    v_total   INTEGER := 0;
    v_replay  TEXT := coalesce(nullif(current_setting('claimius.replay_mode', TRUE), ''), 'false');
BEGIN
    PERFORM set_config('claimius.replay_mode', 'true', TRUE);
    BEGIN
        FOR v_table IN
            SELECT ti.object_type, ti.table_name
            FROM claimius.table_info ti
            WHERE ti.schema_name = 'claimius'
              AND ti.has_sa_created_by
              AND ti.object_type <> 'claimius.audit'
            ORDER BY 1
        LOOP
            EXECUTE format($q$
                UPDATE claimius.%1$I r
                SET sa_created_by = s.user_claim_id
                FROM (
                    SELECT t.id, (array_agg(uc.id))[1] AS user_claim_id
                    FROM claimius.%1$I t
                        JOIN claimius.user_claim uc
                            ON uc.user_id = t.sa_created_by
                           AND uc.sa_deleted_at IS NULL
                    WHERE NOT EXISTS (SELECT 1 FROM claimius.user_claim x WHERE x.id = t.sa_created_by)
                      AND EXISTS (SELECT 1 FROM claimius.samna_user u WHERE u.user_id = t.sa_created_by)
                    GROUP BY t.id
                    HAVING count(DISTINCT uc.id) = 1
                ) s
                WHERE r.id = s.id$q$, v_table.table_name);
            GET DIAGNOSTICS v_count = ROW_COUNT;
            v_total := v_total + v_count;
        END LOOP;
    END;
    PERFORM set_config('claimius.replay_mode', v_replay, TRUE);
    RETURN v_total;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius._restamp_created_by() IS 'Rewrites each sa_created_by that is the user_id of a samna_user holding exactly one live user_claim to that user_claim.id, under replay_mode, and leaves every other stamp. audit keeps its own. Idempotent. Run by the base set. Returns the rows rewritten.';

GRANT EXECUTE ON FUNCTION claimius._restamp_created_by()
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius.create_root_organization(text,uuid,text,text,uuid,text);
DROP FUNCTION IF EXISTS claimius.upsert_root_organization(text,uuid,text,text,uuid,text);
CREATE OR REPLACE FUNCTION claimius.upsert_root_organization(
    p_name              TEXT,
    p_actor_user_claim_id UUID,
    p_description       TEXT DEFAULT NULL,
    p_id                UUID DEFAULT NULL,
    p_external_id       TEXT DEFAULT NULL,
    p_kind              TEXT DEFAULT NULL
) RETURNS JSONB AS $$
DECLARE
    v_row   claimius.organization;
BEGIN
    p_id := claimius.ensure_uuid_null(p_id);

    SELECT * INTO v_row
    FROM claimius.organization
    WHERE TRUE
      AND id = p_id
      AND sa_deleted_at IS NULL
      AND sa_owner_id = id
    LIMIT 1;

    IF v_row.id IS NOT NULL THEN
        RETURN jsonb_build_object('organization', to_jsonb(v_row));
    END IF;

    INSERT INTO claimius.organization (
        id, name, description, kind, external_id,
        sa_level, sa_created_by
    ) VALUES (
                 coalesce(p_id, gen_random_uuid()), p_name, p_description, p_kind, p_external_id,
                 0, p_actor_user_claim_id
             )
    RETURNING * INTO v_row;

    RETURN jsonb_build_object('organization', to_jsonb(v_row));
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.upsert_root_organization(TEXT, UUID, TEXT, UUID, TEXT, TEXT) IS 'Creates a new root organization of type entity with self referencing sa_owner_id and sa_root_id. A call with p_id returns the live root of that id when it exists; the name is never matched, so two roots may share a name.';

GRANT EXECUTE ON FUNCTION claimius.upsert_root_organization(TEXT, UUID, TEXT, UUID, TEXT, TEXT)
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius.init(text);
CREATE OR REPLACE FUNCTION claimius.upsert_disciple_state(
    p_disciple_app_slug TEXT DEFAULT NULL
)
    RETURNS JSONB AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM claimius.disciple_state) THEN
        INSERT INTO claimius.disciple_state (last_applied_seq)
        VALUES (0);
    END IF;

    INSERT INTO claimius.samna_user (user_id, status, type, first_name)
    VALUES (claimius.anonymous_user_id(), 'active', 'anonymous', 'Public')
    ON CONFLICT (user_id) WHERE sa_deleted_at IS NULL DO NOTHING;

    PERFORM claimius._grant_disciple_roles();

    RAISE NOTICE 'Disciple initialized. Sync layer must populate all tables from prophet.';

    RETURN '{}'::JSONB;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.upsert_disciple_state(p_disciple_app_slug text) IS 'Bootstrap as a disciple. Ensures the sync cursor row, the anonymous user of anonymous_user_id() for a disciple that runs without a prophet, and grants disciple roles. App identity comes from env. State arrives from prophet via sync.';

GRANT EXECUTE ON FUNCTION claimius.upsert_disciple_state(p_disciple_app_slug text)
    TO claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.ensure_app_user(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS claimius.ensure_app_user(uuid,text,text,text,text,text,text,text);
CREATE OR REPLACE FUNCTION claimius.upsert_app_user(
    p_user_id    UUID,
    p_first_name TEXT DEFAULT NULL,
    p_last_name  TEXT DEFAULT NULL,
    p_user_name  TEXT DEFAULT NULL,
    p_email      TEXT DEFAULT NULL,
    p_phone      TEXT DEFAULT NULL,
    p_external_id TEXT DEFAULT NULL,
    p_user_image TEXT DEFAULT NULL
) RETURNS JSONB AS $$
DECLARE
    v_user_row    claimius.samna_user;
BEGIN
    p_user_id := claimius.ensure_uuid_null(p_user_id);

    SELECT * INTO v_user_row FROM claimius.samna_user
    WHERE user_id = p_user_id AND sa_deleted_at IS NULL;

    IF NOT FOUND THEN
        INSERT INTO claimius.samna_user (
            user_id, first_name, last_name, user_name, user_image,
            email, phone, external_id, status, type
        )
        VALUES (
                   COALESCE(p_user_id, gen_random_uuid()),
                   p_first_name, p_last_name, p_user_name, p_user_image,
                   p_email, p_phone, p_external_id, 'active', 'user'
               )
        RETURNING * INTO v_user_row;
    END IF;

    RETURN jsonb_build_object('samna_user', to_jsonb(v_user_row));
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.upsert_app_user(p_user_id uuid, p_first_name text, p_last_name text, p_user_name text, p_email text, p_phone text, p_external_id text, p_user_image text) IS 'Upserts the samna_user row. Idempotent. Claim grants arrive via sync on the disciple.';

GRANT EXECUTE ON FUNCTION claimius.upsert_app_user(p_user_id uuid, p_first_name text, p_last_name text, p_user_name text, p_email text, p_phone text, p_external_id text, p_user_image text)
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius.get_access(UUID, TEXT, INTEGER);

CREATE OR REPLACE FUNCTION claimius.get_owner_descendants(
    p_object_type TEXT,
    p_object_id   UUID
) RETURNS TABLE(object_type TEXT, object_id UUID, hop INTEGER) AS $$
BEGIN
    RETURN QUERY
        SELECT e.descendant_type, e.descendant_id, e.depth
        FROM claimius.inheritance_info e
        WHERE e.tree_type = 'ownership'
          AND e.ancestor_type = p_object_type
          AND e.ancestor_id   = p_object_id
        ORDER BY e.depth;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_owner_descendants(p_object_type text, p_object_id uuid) IS 'Ownership tree descendants of an object, hop 0 = self.';

CREATE OR REPLACE FUNCTION claimius.get_location_descendants(
    p_object_type TEXT,
    p_object_id   UUID
) RETURNS TABLE(object_type TEXT, object_id UUID, hop INTEGER) AS $$
BEGIN
    RETURN QUERY
        SELECT e.descendant_type, e.descendant_id, e.depth
        FROM claimius.inheritance_info e
        WHERE e.tree_type = 'location'
          AND e.ancestor_type = p_object_type
          AND e.ancestor_id   = p_object_id;

    IF p_object_type <> 'claimius.location' THEN
        IF NOT EXISTS (
            SELECT 1 FROM claimius.inheritance_info e
            WHERE e.tree_type = 'location'
              AND e.ancestor_type = p_object_type
              AND e.ancestor_id   = p_object_id
              AND e.depth = 0
        ) THEN
            RETURN QUERY SELECT p_object_type, p_object_id, 0;
        END IF;
    END IF;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_location_descendants(p_object_type text, p_object_id uuid) IS 'Location tree descendants of an object across every registered table located in the subtree.';

CREATE OR REPLACE FUNCTION claimius.get_parenthood_descendants(
    p_object_type TEXT,
    p_object_id   UUID
) RETURNS TABLE(object_type TEXT, object_id UUID, hop INTEGER) AS $$
BEGIN
    RETURN QUERY
        SELECT e.descendant_type, e.descendant_id, e.depth
        FROM claimius.inheritance_info e
        WHERE e.tree_type = 'parenthood'
          AND e.ancestor_type = p_object_type
          AND e.ancestor_id   = p_object_id
        ORDER BY e.depth;

    IF NOT EXISTS (
        SELECT 1 FROM claimius.inheritance_info e
        WHERE e.tree_type = 'parenthood'
          AND e.ancestor_type = p_object_type
          AND e.ancestor_id   = p_object_id
          AND e.depth = 0
    ) THEN
        RETURN QUERY SELECT p_object_type, p_object_id, 0;
    END IF;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_parenthood_descendants(p_object_type text, p_object_id uuid) IS 'Parenthood tree descendants via sa_parent_id, hop 0 = self.';

CREATE OR REPLACE FUNCTION claimius.get_descendants(
    p_object_type TEXT,
    p_object_id   UUID
) RETURNS TABLE(object_type TEXT, object_id UUID, hop INTEGER, tree_type TEXT) AS $$
BEGIN
    RETURN QUERY
        SELECT d.object_type, d.object_id, d.hop, 'ownership'::TEXT
        FROM claimius.get_owner_descendants(p_object_type, p_object_id) d;

    RETURN QUERY
        SELECT d.object_type, d.object_id, d.hop, 'location'::TEXT
        FROM claimius.get_location_descendants(p_object_type, p_object_id) d;

    RETURN QUERY
        SELECT d.object_type, d.object_id, d.hop, 'parenthood'::TEXT
        FROM claimius.get_parenthood_descendants(p_object_type, p_object_id) d;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_descendants(p_object_type text, p_object_id uuid) IS 'Combined descendant walk across owner, location, and parenthood trees.';

GRANT EXECUTE ON FUNCTION claimius.get_owner_descendants(TEXT, UUID)       TO claimius_reader, claimius_disciple_client;
GRANT EXECUTE ON FUNCTION claimius.get_location_descendants(TEXT, UUID)    TO claimius_reader, claimius_disciple_client;
GRANT EXECUTE ON FUNCTION claimius.get_parenthood_descendants(TEXT, UUID)  TO claimius_reader, claimius_disciple_client;
GRANT EXECUTE ON FUNCTION claimius.get_descendants(TEXT, UUID)             TO claimius_reader, claimius_disciple_client;

CREATE OR REPLACE FUNCTION claimius.get_descendants(
    p_object_id  UUID
) RETURNS TABLE(object_type TEXT, object_id UUID, hop INTEGER, tree_type TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp AS $$
    SELECT d.object_type, d.object_id, d.hop, d.tree_type
    FROM claimius.table_info ti
             CROSS JOIN LATERAL claimius.get_descendants(ti.object_type, p_object_id) d
    WHERE EXISTS (
              SELECT 1 FROM claimius.object_info oi
              WHERE oi.object_type = ti.object_type AND oi.object_id = p_object_id
          )
       OR EXISTS (
              SELECT 1 FROM claimius.inheritance_info e
              WHERE e.ancestor_type = ti.object_type AND e.ancestor_id = p_object_id
          )
$$;

COMMENT ON FUNCTION claimius.get_descendants(UUID) IS 'get_descendants(type, id) for the start object alone: the walk runs for each registered type the id is an object or an ancestor of, so a caller that knows only the id walks its owner, location and parenthood subtrees without trying every registered type.';

GRANT EXECUTE ON FUNCTION claimius.get_descendants(UUID) TO claimius_reader, claimius_disciple_client;

CREATE OR REPLACE FUNCTION claimius.get_claim_for_user(
    p_user_claim_id UUID
) RETURNS SETOF claimius.claim AS $$
BEGIN
    RETURN QUERY
        SELECT c.*
        FROM claimius.claim c
                 JOIN claimius.user_claim uc ON uc.claim_id = c.id
        WHERE uc.id = p_user_claim_id
          AND uc.sa_deleted_at IS NULL
          AND c.sa_deleted_at IS NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_claim_for_user(UUID) IS 'The claim a user_claim grants, when both are live.';

GRANT EXECUTE ON FUNCTION claimius.get_claim_for_user(UUID)
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.normalize_object_type(p_object_type TEXT)
RETURNS TEXT AS $$
    SELECT CASE
        WHEN p_object_type IS NULL THEN NULL
        WHEN position('.' IN p_object_type) = 0 THEN p_object_type
        ELSE split_part(p_object_type, '.', 2)
    END;
$$ LANGUAGE sql IMMUTABLE;

COMMENT ON FUNCTION claimius.normalize_object_type(TEXT) IS 'The wire form of an object type: the claimius schema prefix stripped, any other kept.';

GRANT EXECUTE ON FUNCTION claimius.normalize_object_type(TEXT) TO claimius_reader, claimius_writer, claimius_admin, claimius_disciple_client;

CREATE OR REPLACE FUNCTION claimius.graph_type_passes(
    p_object_type     TEXT,
    p_include_types   TEXT[],
    p_exclude_types   TEXT[]
) RETURNS BOOLEAN AS $$
DECLARE
    v_norm TEXT := claimius.normalize_object_type(p_object_type);
BEGIN
    IF p_include_types IS NOT NULL AND array_length(p_include_types, 1) IS NOT NULL THEN
        IF NOT (p_object_type = ANY(p_include_types) OR v_norm = ANY(p_include_types)) THEN
            RETURN FALSE;
        END IF;
    END IF;
    IF p_exclude_types IS NOT NULL AND array_length(p_exclude_types, 1) IS NOT NULL THEN
        IF p_object_type = ANY(p_exclude_types) OR v_norm = ANY(p_exclude_types) THEN
            RETURN FALSE;
        END IF;
    END IF;
    RETURN TRUE;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

COMMENT ON FUNCTION claimius.graph_type_passes(TEXT, TEXT[], TEXT[]) IS 'True when an object type passes the include and exclude filters of a graph call.';

GRANT EXECUTE ON FUNCTION claimius.graph_type_passes(TEXT, TEXT[], TEXT[]) TO claimius_reader, claimius_writer, claimius_admin, claimius_disciple_client;

CREATE OR REPLACE FUNCTION claimius.merge_graphs(p_a JSONB, p_b JSONB)
RETURNS JSONB AS $$
DECLARE
    v_a      JSONB := COALESCE(p_a, '{}'::jsonb);
    v_b      JSONB := COALESCE(p_b, '{}'::jsonb);
    v_a_obj  JSONB := COALESCE(v_a -> 'objects', '{}'::jsonb);
    v_b_obj  JSONB := COALESCE(v_b -> 'objects', '{}'::jsonb);
    v_objs   JSONB := v_a_obj;
    v_links  JSONB;
    v_type   TEXT;
BEGIN
    FOR v_type IN SELECT jsonb_object_keys(v_b_obj) LOOP
        v_objs := jsonb_set(
            v_objs,
            ARRAY[v_type],
            COALESCE(v_objs -> v_type, '{}'::jsonb) || (v_b_obj -> v_type)
        );
    END LOOP;

    WITH all_links AS (
        SELECT l FROM jsonb_array_elements(COALESCE(v_a -> 'links', '[]'::jsonb)) AS l
        UNION
        SELECT l FROM jsonb_array_elements(COALESCE(v_b -> 'links', '[]'::jsonb)) AS l
    )
    SELECT COALESCE(jsonb_agg(l), '[]'::jsonb) INTO v_links FROM all_links;

    RETURN jsonb_build_object('objects', v_objs, 'links', v_links);
END;
$$ LANGUAGE plpgsql IMMUTABLE;

COMMENT ON FUNCTION claimius.merge_graphs(JSONB, JSONB) IS 'Merges two graph documents: the objects maps per type, and the union of the two link lists.';

GRANT EXECUTE ON FUNCTION claimius.merge_graphs(JSONB, JSONB) TO claimius_reader, claimius_writer, claimius_admin, claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.get_graph_links_owner(UUID, UUID, INTEGER, TEXT[], TEXT[], UUID, INTEGER);
DROP FUNCTION IF EXISTS claimius.get_graph_links_owner(UUID, INTEGER, TEXT[], TEXT[], UUID, INTEGER);

DROP FUNCTION IF EXISTS claimius.get_graph_links_owner(UUID, INTEGER, TEXT[], TEXT[], UUID, INTEGER, INTEGER, TEXT, UUID);
DROP FUNCTION IF EXISTS claimius.get_graph_objects(UUID, INTEGER, TEXT[], TEXT[], UUID[], BOOLEAN, BOOLEAN);
DROP FUNCTION IF EXISTS claimius.touch_object_usage(UUID, TEXT, UUID);
DROP FUNCTION IF EXISTS claimius.graph_object_types();
DROP FUNCTION IF EXISTS claimius._prune_graph_rows(JSONB, UUID, UUID, INTEGER, TEXT, UUID);
CREATE OR REPLACE FUNCTION claimius.get_graph_links_owner(
    p_user_id         UUID,
    p_required_access INTEGER DEFAULT 4,
    p_include_types   TEXT[] DEFAULT NULL,
    p_exclude_types   TEXT[] DEFAULT NULL,
    p_start_id        UUID DEFAULT NULL,
    p_depth           INTEGER DEFAULT 0,
    p_width           INTEGER DEFAULT 0,
    p_sort            TEXT DEFAULT 'name',
    p_next_id         UUID DEFAULT NULL
) RETURNS JSONB AS $$
DECLARE
    v_links   JSONB;
    v_nodes   JSONB;
    v_allowed TEXT[] := (SELECT coalesce(array_agg(object_type ORDER BY object_type), ARRAY[]::TEXT[]) FROM claimius.table_info);
    v_reach   UUID[] := ARRAY(
        SELECT claimius.composite_id(uo.object_type, uo.object_id::TEXT)
        FROM claimius.user_object uo
        WHERE uo.user_id = p_user_id
          AND (p_required_access = 0 OR (uo.sa_access & p_required_access) = p_required_access)
          AND (uo.direct_grant OR EXISTS (SELECT 1 FROM claimius._best_grant(uo.grants, p_required_access))));
BEGIN
    IF p_sort IS NULL OR p_sort NOT IN ('name', 'usage') OR p_width IS NULL OR p_width < 0 THEN
        RAISE EXCEPTION 'graph window: p_sort is name or usage and p_width at least 0' USING ERRCODE = '22023';
    END IF;

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN jsonb_build_object('links', '[]'::jsonb);
    END IF;

    WITH descendants AS (
        SELECT uo.object_id, uo.object_type
        FROM claimius.user_object uo
        WHERE uo.user_id = p_user_id
          AND (p_required_access = 0 OR (uo.sa_access & p_required_access) = p_required_access)
          AND uo.object_type = ANY(v_allowed)
          AND claimius.graph_type_passes(uo.object_type, p_include_types, p_exclude_types)

        UNION
        SELECT c.id AS object_id, 'claimius.claim'::TEXT AS object_type
        FROM claimius.claim c
        WHERE TRUE
          AND c.sa_deleted_at IS NULL
          AND claimius.graph_type_passes('claimius.claim', p_include_types, p_exclude_types)
          AND EXISTS (
              SELECT 1 FROM claimius.user_claim uc
              WHERE uc.user_id = p_user_id
                AND uc.claim_id = c.id
                AND uc.sa_deleted_at IS NULL
          )
    ),
    in_scope AS MATERIALIZED (
        SELECT d.object_id, d.object_type
        FROM descendants d
        WHERE p_start_id IS NULL
           OR d.object_id = p_start_id
           OR (d.object_type, d.object_id) IN (
               SELECT ii.descendant_type, ii.descendant_id
               FROM claimius.inheritance_info ii
               WHERE ii.ancestor_type = ANY(v_allowed)
                 AND ii.ancestor_id = p_start_id
                 AND ii.depth >= 1
                 AND (p_depth = 0 OR ii.depth <= p_depth))
    ),
    edges AS (
        SELECT r.source_type, r.source_id, r.target_type, r.target_id, r.tree_type::TEXT AS relation_raw
        FROM (
            SELECT ii.tree_type,
                   ii.ancestor_type   AS source_type,
                   ii.ancestor_id     AS source_id,
                   ii.descendant_type AS target_type,
                   ii.descendant_id   AS target_id,
                   ii.depth,
                   row_number() OVER (PARTITION BY ii.tree_type, ii.descendant_type, ii.descendant_id ORDER BY ii.depth) AS rank
            FROM in_scope vt
                JOIN claimius.inheritance_info ii
                    ON ii.descendant_type = vt.object_type
                   AND ii.descendant_id = vt.object_id
                   AND ii.depth >= 1
            WHERE ii.ancestor_type = ANY(v_allowed)
              AND claimius.composite_id(ii.ancestor_type, ii.ancestor_id::TEXT) = ANY(v_reach)
        ) r
        WHERE r.depth = 1 OR r.rank = 1
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'source_type', claimius.normalize_object_type(source_type),
        'source_id',   source_id,
        'target_type', claimius.normalize_object_type(target_type),
        'target_id',   target_id,
        'relation',    CASE relation_raw WHEN 'ownership' THEN 'owner' ELSE relation_raw END
    )), '[]'::jsonb),
           CASE WHEN p_width > 0 OR p_next_id IS NOT NULL THEN (
               SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object(
                          'object_type', claimius.normalize_object_type(s.object_type),
                          'object_id', s.object_id)), '[]'::jsonb)
               FROM in_scope s) END
    INTO v_links, v_nodes FROM edges;

    IF p_width > 0 OR p_next_id IS NOT NULL THEN
        RETURN claimius._window_links(v_links, v_nodes, p_user_id, p_width, p_sort, p_next_id);
    END IF;

    RETURN jsonb_build_object('links', v_links);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp SET plan_cache_mode = force_custom_plan;

COMMENT ON FUNCTION claimius.get_graph_links_owner(UUID, INTEGER, TEXT[], TEXT[], UUID, INTEGER, INTEGER, TEXT, UUID) IS 'The ownership graph of the objects the user reaches as links: for every object in scope its closest ancestor the user also reaches, tested against the user''s pairs read once into a hashed set, with an optional window of p_width children per parent. Settles nothing.';

GRANT EXECUTE ON FUNCTION claimius.get_graph_links_owner(UUID, INTEGER, TEXT[], TEXT[], UUID, INTEGER, INTEGER, TEXT, UUID) TO claimius_reader, claimius_writer, claimius_admin, claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.get_graph_links_claim(UUID, UUID, INTEGER, TEXT[], TEXT[], UUID, INTEGER);
DROP FUNCTION IF EXISTS claimius.get_graph_links_claim(UUID, INTEGER, TEXT[], TEXT[], UUID, INTEGER);

DROP FUNCTION IF EXISTS claimius.get_graph_links_claim(UUID, INTEGER, TEXT[], TEXT[], UUID, INTEGER, INTEGER, TEXT, UUID);
CREATE OR REPLACE FUNCTION claimius.get_graph_links_claim(
    p_user_id         UUID,
    p_required_access INTEGER DEFAULT 0,
    p_include_types   TEXT[] DEFAULT NULL,
    p_exclude_types   TEXT[] DEFAULT NULL,
    p_start_id        UUID DEFAULT NULL,
    p_depth           INTEGER DEFAULT 0,
    p_width           INTEGER DEFAULT 0,
    p_sort            TEXT DEFAULT 'name',
    p_next_id         UUID DEFAULT NULL
) RETURNS JSONB AS $$
DECLARE
    v_user_row_id UUID;
    v_claim_ids   UUID[];
    v_links       JSONB;
    v_nodes       JSONB;
BEGIN
    IF p_sort IS NULL OR p_sort NOT IN ('name', 'usage') OR p_width IS NULL OR p_width < 0 THEN
        RAISE EXCEPTION 'graph window: p_sort is name or usage and p_width at least 0' USING ERRCODE = '22023';
    END IF;

    PERFORM claimius.reconcile_if_pending(p_user_id);
    PERFORM claimius._settle_directory(p_user_id);
    PERFORM claimius._settle_user_users_diff(p_user_id);

    IF NOT claimius.check_user_active(p_user_id) THEN
        RETURN jsonb_build_object('links', '[]'::jsonb);
    END IF;

    SELECT u.id INTO v_user_row_id
    FROM claimius.samna_user u
    WHERE u.user_id = p_user_id AND u.sa_deleted_at IS NULL
    LIMIT 1;

    IF p_start_id IS NULL THEN
        SELECT array_agg(uc.claim_id) INTO v_claim_ids
        FROM claimius.user_claim uc
        JOIN claimius.claim c ON c.id = uc.claim_id
        WHERE uc.user_id = p_user_id
          AND uc.sa_deleted_at IS NULL
          AND c.sa_deleted_at IS NULL
          AND (p_required_access = 0 OR (c.sa_access & p_required_access) = p_required_access);
    ELSE
        SELECT array_agg(c.id) INTO v_claim_ids
        FROM claimius.claim c
        WHERE c.id = p_start_id
          AND c.sa_deleted_at IS NULL
          AND (p_required_access = 0 OR (c.sa_access & p_required_access) = p_required_access);
    END IF;

    IF v_claim_ids IS NULL THEN
        v_claim_ids := ARRAY[]::UUID[];
    END IF;

    WITH cascade_edges AS (
        SELECT DISTINCT ON (co.id, ii.descendant_type, ii.descendant_id, ii.tree_type)
               co.id AS co_id,
               co.claim_id AS claim_id,
               co.reason AS reason,
               ii.descendant_type AS target_type,
               ii.descendant_id AS target_id,
               ii.tree_type::TEXT AS tree_type,
               ii.depth AS depth
        FROM claimius.claim_object co
        JOIN claimius.claim c ON c.id = co.claim_id AND c.sa_deleted_at IS NULL
        JOIN claimius.inheritance_info ii
               ON ii.ancestor_type = co.object_type
              AND ii.ancestor_id   = co.object_id
              AND ii.depth >= 1
              AND (p_depth = 0 OR ii.depth <= p_depth)
        WHERE TRUE
          AND co.sa_deleted_at IS NULL
          AND co.inherits = TRUE
          AND c.inherits = TRUE
          AND co.claim_id = ANY(v_claim_ids)
          AND claimius.graph_type_passes(ii.descendant_type, p_include_types, p_exclude_types)
        ORDER BY co.id, ii.descendant_type, ii.descendant_id, ii.tree_type, ii.depth ASC
    ),
    spine AS (
        SELECT jsonb_build_object(
            'source_type',  'samna_user',
            'source_id',    v_user_row_id,
            'target_type',  'claim',
            'target_id',    uc.claim_id,
            'relation',     'holds',
            'relation_id',  uc.id,
            'relation_type','user_claim',
            'reason',       uc.reason,
            'starts_at',    uc.starts_at,
            'ends_at',      uc.ends_at
        ) AS link
        FROM claimius.user_claim uc
        WHERE v_user_row_id IS NOT NULL
          AND uc.user_id = p_user_id
          AND uc.sa_deleted_at IS NULL
          AND uc.claim_id = ANY(v_claim_ids)

        UNION ALL
        SELECT jsonb_build_object(
            'source_type',  'claim',
            'source_id',    co.claim_id,
            'target_type',  claimius.normalize_object_type(co.object_type),
            'target_id',    co.object_id,
            'relation',     'direct',
            'relation_id',  co.id,
            'relation_type','claim_object',
            'reason',       co.reason
        )
        FROM claimius.claim_object co
        WHERE TRUE
          AND co.sa_deleted_at IS NULL
          AND co.claim_id = ANY(v_claim_ids)
          AND co.object_id IS NOT NULL
          AND claimius.graph_type_passes(co.object_type, p_include_types, p_exclude_types)

        UNION ALL
        SELECT jsonb_build_object(
            'source_type',  'claim',
            'source_id',    ce.claim_id,
            'target_type',  claimius.normalize_object_type(ce.target_type),
            'target_id',    ce.target_id,
            'relation',     CASE ce.tree_type WHEN 'ownership' THEN 'owner' ELSE ce.tree_type END,
            'relation_id',  ce.co_id,
            'relation_type','claim_object',
            'reason',       ce.reason
        )
        FROM cascade_edges ce

        UNION ALL
        SELECT jsonb_build_object(
            'source_type', 'samna_user',
            'source_id',   v_user_row_id,
            'target_type', 'samna_user',
            'target_id',   u.id,
            'relation',    'visibility'
        )
        FROM claimius.samna_user u
        JOIN claimius._user_users_for_viewer(p_user_id) uu ON uu.target_user_id = u.user_id
        WHERE v_user_row_id IS NOT NULL
          AND p_start_id IS NULL
          AND u.sa_deleted_at IS NULL
          AND u.id <> v_user_row_id

        UNION ALL
        SELECT jsonb_build_object(
            'source_type',  'samna_user',
            'source_id',    su.id,
            'target_type',  claimius.normalize_object_type(ur.object_type),
            'target_id',    ur.object_id,
            'relation',     'user_relation',
            'relation_id',  ur.id,
            'relation_type','user_relation',
            'reason',       ur.description,
            'pinned',       ur.pinned,
            'priority',     ur.priority,
            'used_at',      ur.used_at
        )
        FROM claimius.user_relation ur
        JOIN claimius.samna_user su ON su.user_id = ur.user_id AND su.sa_deleted_at IS NULL
        JOIN claimius.user_object uo
               ON uo.object_id = ur.object_id AND uo.object_type = ur.object_type
              AND uo.user_id = p_user_id
        WHERE TRUE
          AND p_start_id IS NULL
          AND ur.sa_deleted_at IS NULL
          AND ur.user_id = p_user_id
          AND claimius.graph_type_passes(ur.object_type, p_include_types, p_exclude_types)
    )
    SELECT COALESCE(jsonb_agg(link), '[]'::jsonb) INTO v_links FROM spine;

    IF p_width > 0 OR p_next_id IS NOT NULL THEN
        v_nodes := (SELECT coalesce(jsonb_agg(jsonb_build_object('object_type', 'claim', 'object_id', c)), '[]'::jsonb)
                    FROM unnest(v_claim_ids) AS c)
                || CASE WHEN v_user_row_id IS NULL THEN '[]'::jsonb
                        ELSE jsonb_build_array(jsonb_build_object('object_type', 'samna_user', 'object_id', v_user_row_id)) END;
        RETURN claimius._window_links(v_links, v_nodes, p_user_id, p_width, p_sort, p_next_id);
    END IF;

    RETURN jsonb_build_object('links', v_links);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp SET plan_cache_mode = force_custom_plan;

COMMENT ON FUNCTION claimius.get_graph_links_claim(UUID, INTEGER, TEXT[], TEXT[], UUID, INTEGER, INTEGER, TEXT, UUID) IS 'The claim graph as links: the user''s grants, the bindings of the claims, the cascades of inheriting bindings, the users the user sees through _user_users_for_viewer after folding its user_users_diff rows, and the user''s relations, with an optional window of p_width children per parent.';

GRANT EXECUTE ON FUNCTION claimius.get_graph_links_claim(UUID, INTEGER, TEXT[], TEXT[], UUID, INTEGER, INTEGER, TEXT, UUID) TO claimius_reader, claimius_writer, claimius_admin, claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.create_organization_user(UUID, UUID, UUID, JSONB);
DROP FUNCTION IF EXISTS claimius.create_organization_user(UUID, UUID, UUID, JSONB, BOOLEAN);
DROP FUNCTION IF EXISTS claimius.create_organization_user(UUID, UUID, UUID, JSONB, BOOLEAN, JSONB, TEXT);

DROP FUNCTION IF EXISTS claimius.create_organization_user(uuid,uuid,jsonb,boolean,jsonb,text);
DROP FUNCTION IF EXISTS claimius.insert_organization_user(UUID, UUID, JSONB, BOOLEAN, JSONB, TEXT);
DROP FUNCTION IF EXISTS claimius.insert_organization_user(uuid, uuid, jsonb, jsonb, text);
CREATE OR REPLACE FUNCTION claimius.insert_organization_user(
    p_caller_uc  UUID,
    p_owner_id   UUID,
    p_user       JSONB,
    p_identity   JSONB DEFAULT NULL,
    p_reason     TEXT DEFAULT NULL,
    p_upsert     BOOLEAN DEFAULT FALSE
) RETURNS JSONB AS $$
DECLARE
    v_user_id           UUID;
    v_external_id       TEXT;
    v_identity_id       TEXT;
    v_claim_id          UUID;
    v_root_id           UUID;
    v_created           BOOLEAN;
    v_user_row          claimius.samna_user;
    v_token_row         claimius.user_identity;
    v_caller_user_id    UUID;
    v_existing_uc       claimius.user_claim;
    v_existing_virtual  claimius.claim;
    v_existing_caller   claimius.user_claim;
    v_existing_obj      claimius.claim_object;
    v_claim_user        JSONB;
    v_virtual_claim     JSONB;
    v_virtual_claim_id  UUID;
    v_claim_obj         JSONB;
    v_caller_user_claim JSONB;
BEGIN
    v_user_id     := NULLIF(NULLIF(p_user ->> 'user_id', ''), '00000000-0000-0000-0000-000000000000')::UUID;
    v_claim_id    := NULLIF(p_user ->> 'claim_id', '')::UUID;
    v_external_id := NULLIF(p_user ->> 'external_id', '');

    IF v_claim_id IS NULL THEN
        RAISE EXCEPTION 'claim_id required';
    END IF;
    IF p_owner_id IS NULL THEN
        RAISE EXCEPTION 'owner_id required';
    END IF;

    SELECT sa_root_id INTO v_root_id
      FROM claimius.organization
     WHERE id = p_owner_id
       AND sa_deleted_at IS NULL;

    IF v_root_id IS NULL THEN
        RAISE EXCEPTION 'owner_id invalid';
    END IF;

    IF p_caller_uc IS NOT NULL THEN
        SELECT user_id INTO v_caller_user_id
          FROM claimius.user_claim
         WHERE id = p_caller_uc
           AND sa_deleted_at IS NULL;

        IF v_caller_user_id IS NULL THEN
            RAISE EXCEPTION 'caller user_claim invalid';
        END IF;
    END IF;

    IF p_identity IS NOT NULL THEN
        v_identity_id := NULLIF(p_identity ->> 'external_id', '');
        IF v_identity_id IS NULL THEN
            RAISE EXCEPTION 'identity external_id required';
        END IF;
        SELECT * INTO v_token_row
          FROM claimius.user_identity
         WHERE sa_owner_id = p_owner_id
           AND external_id = v_identity_id
           AND sa_deleted_at IS NULL
         LIMIT 1;
        IF v_token_row.user_id IS NOT NULL THEN
            v_user_id := v_token_row.user_id;
        END IF;
    END IF;

    v_created := v_user_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM claimius.samna_user
         WHERE user_id = v_user_id
           AND sa_deleted_at IS NULL
    );

    IF NOT p_upsert AND p_identity IS NULL THEN
        IF NOT v_created THEN
            RAISE EXCEPTION 'user_id already exists' USING ERRCODE = '23505';
        END IF;
        IF v_external_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM claimius.samna_user
             WHERE external_id = v_external_id
               AND sa_deleted_at IS NULL
        ) THEN
            RAISE EXCEPTION 'external_id already exists' USING ERRCODE = '23505';
        END IF;
    END IF;

    INSERT INTO claimius.samna_user (
        user_id, first_name, last_name, user_name, user_image,
        email, phone, external_id, status, type
    ) VALUES (
        COALESCE(v_user_id, gen_random_uuid()),
        NULLIF(p_user ->> 'first_name', ''),
        NULLIF(p_user ->> 'last_name', ''),
        NULLIF(p_user ->> 'user_name', ''),
        NULLIF(p_user ->> 'user_image', ''),
        NULLIF(p_user ->> 'email', ''),
        NULLIF(p_user ->> 'phone', ''),
        v_external_id,
        COALESCE(NULLIF(p_user ->> 'status', ''), 'active')::claimius.user_status,
        'user'
    )
    ON CONFLICT (user_id) WHERE sa_deleted_at IS NULL DO UPDATE SET
        first_name    = COALESCE(EXCLUDED.first_name, claimius.samna_user.first_name),
        last_name     = COALESCE(EXCLUDED.last_name, claimius.samna_user.last_name),
        user_name     = COALESCE(EXCLUDED.user_name, claimius.samna_user.user_name),
        user_image    = COALESCE(EXCLUDED.user_image, claimius.samna_user.user_image),
        email         = COALESCE(EXCLUDED.email, claimius.samna_user.email),
        phone         = COALESCE(EXCLUDED.phone, claimius.samna_user.phone),
        external_id   = COALESCE(EXCLUDED.external_id, claimius.samna_user.external_id),
        sa_updated_at = now()
    RETURNING * INTO v_user_row;

    SELECT * INTO v_existing_uc
      FROM claimius.user_claim
     WHERE claim_id = v_claim_id
       AND user_id = v_user_row.user_id
       AND sa_deleted_at IS NULL
     LIMIT 1;

    IF v_existing_uc.id IS NOT NULL THEN
        v_claim_user := jsonb_build_object('user_claim', to_jsonb(v_existing_uc));
    ELSE
        v_claim_user := claimius.insert_user_claim(
            p_claim_id      => v_claim_id,
            p_user_id       => v_user_row.user_id,
            p_sa_owner_id   => p_owner_id,
            p_sa_created_by => p_caller_uc,
            p_reason        => p_reason
        );
    END IF;

    SELECT * INTO v_existing_virtual
      FROM claimius.claim
     WHERE name = 'user:' || v_user_row.user_id::text
       AND type = 'virtual'
       AND sa_deleted_at IS NULL
     LIMIT 1;

    IF v_existing_virtual.id IS NOT NULL THEN
        v_virtual_claim    := jsonb_build_object('claim', to_jsonb(v_existing_virtual));
        v_virtual_claim_id := v_existing_virtual.id;
    ELSE
        v_virtual_claim := claimius.insert_claim(
            p_name          => 'user:' || v_user_row.user_id::text,
            p_description   => NULL,
            p_sa_access     => 15,
            p_sa_owner_id   => p_owner_id,
            p_sa_root_id    => v_root_id,
            p_sa_created_by => p_caller_uc,
            p_inherits      => TRUE,
            p_type          => 'virtual'
        );
        v_virtual_claim_id := (v_virtual_claim -> 'claim' ->> 'id')::UUID;
    END IF;

    SELECT * INTO v_existing_obj
      FROM claimius.claim_object
     WHERE claim_id = v_virtual_claim_id
       AND object_id = v_user_row.user_id
       AND object_type = 'claimius.samna_user'
       AND sa_deleted_at IS NULL
     LIMIT 1;

    IF v_existing_obj.id IS NOT NULL THEN
        v_claim_obj := jsonb_build_object('claim_object', to_jsonb(v_existing_obj));
    ELSE
        v_claim_obj := claimius.insert_claim_object(
            p_claim_id      => v_virtual_claim_id,
            p_sa_owner_id   => p_owner_id,
            p_sa_root_id    => v_root_id,
            p_sa_created_by => p_caller_uc,
            p_object_id     => v_user_row.user_id,
            p_object_type   => 'claimius.samna_user'
        );
    END IF;

    IF v_caller_user_id IS NOT NULL THEN
        SELECT * INTO v_existing_caller
          FROM claimius.user_claim
         WHERE claim_id = v_virtual_claim_id
           AND user_id = v_caller_user_id
           AND sa_deleted_at IS NULL
         LIMIT 1;

        IF v_existing_caller.id IS NOT NULL THEN
            v_caller_user_claim := jsonb_build_object('user_claim', to_jsonb(v_existing_caller));
        ELSE
            v_caller_user_claim := claimius.insert_user_claim(
                p_claim_id      => v_virtual_claim_id,
                p_user_id       => v_caller_user_id,
                p_sa_owner_id   => p_owner_id,
                p_sa_created_by => p_caller_uc
            );
        END IF;
    END IF;

    IF p_identity IS NOT NULL THEN
        INSERT INTO claimius.user_identity (
            user_id, id_claim, external_id, type, claim_id, data, sa_owner_id, sa_created_by
        ) VALUES (
            v_user_row.user_id,
            COALESCE(NULLIF(p_identity ->> 'id_claim', ''), 'sub'),
            v_identity_id,
            COALESCE(NULLIF(p_identity ->> 'type', ''), 'token'),
            v_claim_id,
            p_identity -> 'data',
            p_owner_id,
            p_caller_uc
        )
        ON CONFLICT (sa_owner_id, external_id) WHERE sa_deleted_at IS NULL DO UPDATE SET
            user_id       = EXCLUDED.user_id,
            id_claim      = EXCLUDED.id_claim,
            type          = EXCLUDED.type,
            claim_id      = EXCLUDED.claim_id,
            data          = EXCLUDED.data,
            sa_updated_at = now()
        RETURNING * INTO v_token_row;
    END IF;

    RETURN jsonb_build_object(
        'samna_user',        to_jsonb(v_user_row),
        'created',           v_created,
        'user_claim',        v_claim_user        -> 'user_claim',
        'virtual_claim',     v_virtual_claim     -> 'claim',
        'claim_object',      v_claim_obj         -> 'claim_object',
        'caller_user_claim', v_caller_user_claim -> 'user_claim',
        'user_identity',     CASE WHEN p_identity IS NULL THEN NULL ELSE to_jsonb(v_token_row) END
    );
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.insert_organization_user(UUID, UUID, JSONB, JSONB, TEXT, BOOLEAN) IS
    'Adds a user to an organization: the one samna_user row of the user is inserted, with its id from gen_random_uuid when the body names none, or upserted on its user_id. Without p_identity and with p_upsert FALSE, a live user_id or external_id already present raises 23505. With p_identity, an outside identity {id_claim, external_id, type, data} of the owner organization names the user: a user_identity of the owner and external_id reuses its user, the call upserts, and the user_identity is written. Grants the supplied claim with p_reason, ensures a per-user virtual claim with full access bound to the user, and when p_caller_uc is not null grants that virtual claim to the caller, which must be a live user_claim. Returns samna_user, created, user_claim, virtual_claim, claim_object, caller_user_claim and user_identity.';

GRANT EXECUTE ON FUNCTION claimius.insert_organization_user(UUID, UUID, JSONB, JSONB, TEXT, BOOLEAN)
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.insert_organization_guest(
    p_caller_uc  UUID,
    p_owner_id   UUID,
    p_user       JSONB,
    p_ends_at    TIMESTAMPTZ,
    p_reason     TEXT DEFAULT NULL
) RETURNS JSONB AS $$
DECLARE
    v_email             TEXT := NULLIF(lower(btrim(p_user ->> 'email')), '');
    v_phone             TEXT := NULLIF(btrim(p_user ->> 'phone'), '');
    v_claim_id          UUID := NULLIF(p_user ->> 'claim_id', '')::UUID;
    v_root_id           UUID;
    v_created           BOOLEAN := FALSE;
    v_identity          claimius.guest_identity;
    v_user_row          claimius.samna_user;
    v_caller_user_id    UUID;
    v_existing_uc       claimius.user_claim;
    v_existing_virtual  claimius.claim;
    v_existing_caller   claimius.user_claim;
    v_existing_obj      claimius.claim_object;
    v_claim_user        JSONB;
    v_virtual_claim     JSONB;
    v_virtual_claim_id  UUID;
    v_claim_obj         JSONB;
    v_caller_user_claim JSONB;
BEGIN
    IF v_claim_id IS NULL THEN
        RAISE EXCEPTION 'claim_id required';
    END IF;
    IF p_owner_id IS NULL THEN
        RAISE EXCEPTION 'owner_id required';
    END IF;
    IF p_ends_at IS NULL THEN
        RAISE EXCEPTION 'ends_at required';
    END IF;

    SELECT sa_root_id INTO v_root_id
      FROM claimius.organization
     WHERE id = p_owner_id
       AND sa_deleted_at IS NULL;
    IF v_root_id IS NULL THEN
        RAISE EXCEPTION 'owner_id invalid';
    END IF;

    IF p_caller_uc IS NOT NULL THEN
        SELECT user_id INTO v_caller_user_id
          FROM claimius.user_claim
         WHERE id = p_caller_uc
           AND sa_deleted_at IS NULL;
        IF v_caller_user_id IS NULL THEN
            RAISE EXCEPTION 'caller user_claim invalid';
        END IF;
    END IF;

    IF v_email IS NOT NULL OR v_phone IS NOT NULL THEN
        SELECT * INTO v_identity
          FROM claimius.guest_identity
         WHERE sa_owner_id = p_owner_id
           AND ((v_email IS NOT NULL AND email = v_email) OR (v_phone IS NOT NULL AND phone = v_phone))
         ORDER BY sa_deleted_at IS NOT NULL, sa_updated_at DESC
         LIMIT 1;
    END IF;

    IF v_identity.user_id IS NOT NULL THEN
        UPDATE claimius.samna_user
           SET first_name    = COALESCE(NULLIF(p_user ->> 'first_name', ''), first_name),
               last_name     = COALESCE(NULLIF(p_user ->> 'last_name', ''), last_name),
               email         = COALESCE(v_email, email),
               phone         = COALESCE(v_phone, phone),
               sa_deleted_at = NULL,
               sa_updated_at = now()
         WHERE id = (
                SELECT u.id FROM claimius.samna_user u
                 WHERE u.user_id = v_identity.user_id
                   AND u.type = 'guest'
                 ORDER BY u.sa_deleted_at IS NOT NULL, u.sa_deleted_at DESC
                 LIMIT 1)
           AND NOT EXISTS (
                SELECT 1 FROM claimius.samna_user l
                 WHERE l.user_id = v_identity.user_id
                   AND l.type <> 'guest'
                   AND l.sa_deleted_at IS NULL)
        RETURNING * INTO v_user_row;
    END IF;

    IF v_user_row.id IS NULL THEN
        v_created := TRUE;
        v_identity := NULL;
        INSERT INTO claimius.samna_user (first_name, last_name, email, phone, status, type)
        VALUES (
            NULLIF(p_user ->> 'first_name', ''),
            NULLIF(p_user ->> 'last_name', ''),
            v_email,
            v_phone,
            'active',
            'guest'
        )
        RETURNING * INTO v_user_row;
    END IF;

    SELECT * INTO v_existing_uc
      FROM claimius.user_claim
     WHERE claim_id = v_claim_id
       AND user_id = v_user_row.user_id
       AND sa_deleted_at IS NULL
     LIMIT 1;

    IF v_existing_uc.id IS NOT NULL THEN
        v_claim_user := jsonb_build_object('user_claim', to_jsonb(v_existing_uc));
    ELSE
        v_claim_user := claimius.insert_user_claim(
            p_claim_id      => v_claim_id,
            p_user_id       => v_user_row.user_id,
            p_sa_owner_id   => p_owner_id,
            p_sa_created_by => p_caller_uc,
            p_reason        => p_reason
        );
    END IF;

    SELECT * INTO v_existing_virtual
      FROM claimius.claim
     WHERE name = 'user:' || v_user_row.user_id::text
       AND type = 'virtual'
       AND sa_deleted_at IS NULL
     LIMIT 1;

    IF v_existing_virtual.id IS NOT NULL THEN
        v_virtual_claim    := jsonb_build_object('claim', to_jsonb(v_existing_virtual));
        v_virtual_claim_id := v_existing_virtual.id;
    ELSE
        v_virtual_claim := claimius.insert_claim(
            p_name          => 'user:' || v_user_row.user_id::text,
            p_description   => NULL,
            p_sa_access     => 15,
            p_sa_owner_id   => p_owner_id,
            p_sa_root_id    => v_root_id,
            p_sa_created_by => p_caller_uc,
            p_inherits      => TRUE,
            p_type          => 'virtual'
        );
        v_virtual_claim_id := (v_virtual_claim -> 'claim' ->> 'id')::UUID;
    END IF;

    SELECT * INTO v_existing_obj
      FROM claimius.claim_object
     WHERE claim_id = v_virtual_claim_id
       AND object_id = v_user_row.user_id
       AND object_type = 'claimius.samna_user'
       AND sa_deleted_at IS NULL
     LIMIT 1;

    IF v_existing_obj.id IS NOT NULL THEN
        v_claim_obj := jsonb_build_object('claim_object', to_jsonb(v_existing_obj));
    ELSE
        v_claim_obj := claimius.insert_claim_object(
            p_claim_id      => v_virtual_claim_id,
            p_sa_owner_id   => p_owner_id,
            p_sa_root_id    => v_root_id,
            p_sa_created_by => p_caller_uc,
            p_object_id     => v_user_row.user_id,
            p_object_type   => 'claimius.samna_user'
        );
    END IF;

    IF v_caller_user_id IS NOT NULL THEN
        SELECT * INTO v_existing_caller
          FROM claimius.user_claim
         WHERE claim_id = v_virtual_claim_id
           AND user_id = v_caller_user_id
           AND sa_deleted_at IS NULL
         LIMIT 1;

        IF v_existing_caller.id IS NOT NULL THEN
            v_caller_user_claim := jsonb_build_object('user_claim', to_jsonb(v_existing_caller));
        ELSE
            v_caller_user_claim := claimius.insert_user_claim(
                p_claim_id      => v_virtual_claim_id,
                p_user_id       => v_caller_user_id,
                p_sa_owner_id   => p_owner_id,
                p_sa_created_by => p_caller_uc
            );
        END IF;
    END IF;

    IF v_identity.id IS NOT NULL THEN
        UPDATE claimius.guest_identity
           SET email         = COALESCE(v_email, email),
               phone         = COALESCE(v_phone, phone),
               ends_at       = GREATEST(ends_at, p_ends_at),
               sa_deleted_at = NULL,
               sa_updated_at = now()
         WHERE id = v_identity.id
        RETURNING * INTO v_identity;
    ELSE
        INSERT INTO claimius.guest_identity (user_id, email, phone, ends_at, sa_owner_id, sa_created_by)
        VALUES (v_user_row.user_id, v_email, v_phone, p_ends_at, p_owner_id, p_caller_uc)
        RETURNING * INTO v_identity;
    END IF;

    RETURN jsonb_build_object(
        'samna_user',        to_jsonb(v_user_row),
        'created',           v_created,
        'user_claim',        v_claim_user        -> 'user_claim',
        'virtual_claim',     v_virtual_claim     -> 'claim',
        'claim_object',      v_claim_obj         -> 'claim_object',
        'caller_user_claim', v_caller_user_claim -> 'user_claim',
        'guest_identity',    to_jsonb(v_identity)
    );
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.insert_organization_guest(UUID, UUID, JSONB, TIMESTAMPTZ, TEXT) IS
    'The gate of a guest user a disciple registers. A guest_identity of the owner organization whose email or phone matches p_user reuses its guest, undeleting a soft deleted one and moving ends_at later, unless the user_id now belongs to a regular user; otherwise a samna_user of type guest is inserted, with or without email and phone. Grants the supplied claim with p_reason, ensures the per-user virtual claim bound to the guest, grants it to the caller when p_caller_uc is not null, and writes the guest_identity. Returns samna_user, created, user_claim, virtual_claim, claim_object, caller_user_claim and guest_identity.';

GRANT EXECUTE ON FUNCTION claimius.insert_organization_guest(UUID, UUID, JSONB, TIMESTAMPTZ, TEXT)
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.notify_notification() RETURNS trigger AS $$
BEGIN
    PERFORM pg_notify('claimius_notification',
        json_build_object('user_id', NEW.user_id, 'id', NEW.id)::text);
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.notify_notification() IS 'Trigger function. Wakes the live layer with the recipient and row id on the claimius_notification channel after an insert.';

GRANT EXECUTE ON FUNCTION claimius.notify_notification()
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.notify_object(
    p_app_id UUID, p_title TEXT, p_description TEXT, p_style JSONB, p_type TEXT,
    p_link TEXT, p_object_type TEXT, p_object_id UUID, p_created_by UUID,
    p_owner_id UUID, p_repeats_at INTERVAL
) RETURNS INTEGER AS $$
    SELECT claimius.reconcile_if_pending(a.user_id, p_object_type, p_object_id)
    FROM claimius._affected_users_for_object(p_object_type, p_object_id) a
    WHERE p_created_by IS NULL OR a.user_id <> p_created_by;

    WITH inserted AS (
        INSERT INTO claimius.notification
            (user_id, title, description, style, type, link,
             object_id, object_type, sa_created_by, sa_owner_id, repeats_at)
        SELECT uo.user_id, p_title, p_description,
               COALESCE(p_style, '{}'::jsonb), p_type, p_link,
               p_object_id, p_object_type, p_created_by, p_owner_id, p_repeats_at
        FROM claimius.user_object uo
        WHERE uo.object_type = p_object_type
          AND uo.object_id = p_object_id
          AND (uo.sa_access & 4) <> 0
          AND (p_created_by IS NULL OR uo.user_id <> p_created_by)
        RETURNING 1
    )
    SELECT count(*)::INTEGER FROM inserted;
$$ LANGUAGE sql;

COMMENT ON FUNCTION claimius.notify_object(UUID, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, UUID, UUID, UUID, INTERVAL) IS 'Fans a notification out to every user holding read access on the object, excluding the triggering user. Settles first the pair of every user who may hold the object, so a reader who has not read it since the last write is reached. Returns the number of rows inserted.';

GRANT EXECUTE ON FUNCTION claimius.notify_object(UUID, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, UUID, UUID, UUID, INTERVAL)
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.notify_user(
    p_app_id UUID, p_title TEXT, p_description TEXT, p_style JSONB, p_type TEXT,
    p_link TEXT, p_object_type TEXT, p_object_id UUID, p_created_by UUID,
    p_owner_id UUID, p_repeats_at INTERVAL, p_user_ids UUID[]
) RETURNS INTEGER AS $$
    WITH inserted AS (
        INSERT INTO claimius.notification
            (user_id, title, description, style, type, link,
             object_id, object_type, sa_created_by, sa_owner_id, repeats_at)
        SELECT su.user_id, p_title, p_description,
               COALESCE(p_style, '{}'::jsonb), p_type, p_link,
               p_object_id, p_object_type, p_created_by, p_owner_id, p_repeats_at
        FROM claimius.samna_user su
        WHERE su.user_id = ANY(p_user_ids)
          AND su.status = 'active'
          AND su.sa_deleted_at IS NULL
        RETURNING 1
    )
    SELECT count(*)::INTEGER FROM inserted;
$$ LANGUAGE sql;

COMMENT ON FUNCTION claimius.notify_user(UUID, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, UUID, UUID, UUID, INTERVAL, UUID[]) IS 'Writes a notification straight to each named active user. Returns the number of rows inserted.';

GRANT EXECUTE ON FUNCTION claimius.notify_user(UUID, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, UUID, UUID, UUID, INTERVAL, UUID[])
    TO claimius_disciple_client, claimius_writer, claimius_admin, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.insert_secret(
    p_key           TEXT,
    p_value         TEXT,
    p_expires_at    TIMESTAMPTZ,
    p_sa_owner_id   UUID,
    p_sa_created_by UUID
) RETURNS JSONB AS $$
DECLARE
    v_claim_id UUID;
    v_root_id  UUID;
    v_secret   claimius.samna_secret;
    v_binding  JSONB;
BEGIN
    SELECT claim_id INTO v_claim_id
      FROM claimius.user_claim
     WHERE id = p_sa_created_by
       AND sa_deleted_at IS NULL;
    IF v_claim_id IS NULL THEN
        RAISE EXCEPTION 'created_by invalid';
    END IF;

    SELECT sa_root_id INTO v_root_id
      FROM claimius.organization
     WHERE id = p_sa_owner_id
       AND sa_deleted_at IS NULL;
    IF v_root_id IS NULL THEN
        RAISE EXCEPTION 'owner_id invalid';
    END IF;

    INSERT INTO claimius.samna_secret (key, value, expires_at, sa_owner_id, sa_created_by)
    VALUES (p_key, p_value, p_expires_at, p_sa_owner_id, p_sa_created_by)
    RETURNING * INTO v_secret;

    v_binding := claimius.insert_claim_object(
        p_claim_id      => v_claim_id,
        p_sa_owner_id   => p_sa_owner_id,
        p_sa_root_id    => v_root_id,
        p_sa_created_by => p_sa_created_by,
        p_object_id     => v_secret.id,
        p_object_type   => 'claimius.samna_secret',
        p_sa_access     => 7,
        p_inherits      => TRUE
    );

    RETURN jsonb_build_object(
        'samna_secret', to_jsonb(v_secret),
        'claim_object', v_binding -> 'claim_object'
    );
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.insert_secret(TEXT, TEXT, TIMESTAMPTZ, UUID, UUID) IS 'Stores a secret of an app, its value already encrypted under the app seed, owned by an organization, and binds it to the claim of the actor p_sa_created_by with owner, write and read, so the secret is reached through the actor''s claim as on the prophet. Returns samna_secret and claim_object.';

GRANT EXECUTE ON FUNCTION claimius.insert_secret(TEXT, TEXT, TIMESTAMPTZ, UUID, UUID)
    TO claimius_disciple_client;

CREATE OR REPLACE FUNCTION claimius.get_orphan_bindings(
    p_grace  INTERVAL DEFAULT '10 minutes'
) RETURNS SETOF claimius.claim_object
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp AS $$
DECLARE
    v_table RECORD;
BEGIN
    FOR v_table IN
        SELECT ti.schema_name, ti.table_name, ti.object_type
        FROM claimius.table_info ti
        WHERE NOT ti.is_internal
    LOOP
        RETURN QUERY EXECUTE format(
            'SELECT co.* FROM claimius.claim_object co
             WHERE co.object_type = %L
               AND co.object_id IS NOT NULL
               AND co.sa_deleted_at IS NULL
               AND co.sa_created_at < now() - $1
               AND NOT EXISTS (SELECT 1 FROM %I.%I t WHERE t.id = co.object_id)
             ORDER BY co.sa_created_at',
            v_table.object_type, v_table.schema_name, v_table.table_name)
        USING p_grace;
    END LOOP;
END;
$$;

COMMENT ON FUNCTION claimius.get_orphan_bindings(INTERVAL) IS 'Live bindings on a registered table of the host whose object does not exist there, older than p_grace so a binding copied ahead of the transaction that creates its object is never taken: what a routed write left on the prophet when the host''s own transaction failed after it.';

GRANT EXECUTE ON FUNCTION claimius.get_orphan_bindings(INTERVAL)
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius.get_orphan_claims(INTERVAL);

CREATE OR REPLACE FUNCTION claimius._check_code_owner(
    p_claim_id      UUID,
    p_actor_user_id UUID
) RETURNS UUID AS $$
DECLARE
    v_created_by UUID;
    v_actor_uc   UUID;
    v_made       BOOLEAN;
BEGIN
    SELECT c.sa_created_by INTO v_created_by
      FROM claimius.claim c
     WHERE c.id = p_claim_id AND c.sa_deleted_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'claim % not found', p_claim_id USING ERRCODE = 'P0404';
    END IF;

    SELECT a.user_claim_id, a.direct_grant INTO v_actor_uc, v_made
      FROM claimius.get_access(p_actor_user_id, p_claim_id, 'claimius.claim', 1) a
     LIMIT 1;
    IF v_actor_uc IS NULL AND v_made AND EXISTS (
        SELECT 1 FROM claimius.user_claim uc
        WHERE uc.id = v_created_by AND uc.user_id = p_actor_user_id AND uc.sa_deleted_at IS NULL
    ) THEN
        v_actor_uc := v_created_by;
    END IF;
    IF v_actor_uc IS NULL THEN
        SELECT a.user_claim_id INTO v_actor_uc
          FROM claimius.get_direct_access(p_actor_user_id, p_claim_id, 'claimius.claim', 1) a
         LIMIT 1;
    END IF;
    IF v_actor_uc IS NULL THEN
        RAISE EXCEPTION 'the actor does not own claim %', p_claim_id USING ERRCODE = 'P0403';
    END IF;
    RETURN v_actor_uc;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius._check_code_owner(UUID, UUID) IS 'The grant by which the actor owns a claim, the check every code write runs: the grant get_access chose, or, when no grant covers OWNER and the creator''s own access does, the grant the actor created the claim under. Raises P0404 for an unknown claim and P0403 when the actor does not own it.';

GRANT EXECUTE ON FUNCTION claimius._check_code_owner(UUID, UUID)
    TO claimius_disciple_client, claimius_reader;

DROP FUNCTION IF EXISTS claimius.update_claim_guest(UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS claimius.upsert_guest_user(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT);


CREATE OR REPLACE FUNCTION claimius.insert_code(
    p_actor_user_id UUID,
    p_claim_id      UUID,
    p_hash          TEXT,
    p_kind          TEXT,
    p_object_id     UUID DEFAULT NULL,
    p_object_type   TEXT DEFAULT NULL,
    p_data          JSONB DEFAULT NULL,
    p_starts_at     TIMESTAMPTZ DEFAULT NULL,
    p_ends_at       TIMESTAMPTZ DEFAULT NULL,
    p_count         INTEGER DEFAULT 0
) RETURNS JSONB AS $$
DECLARE
    v_actor_uc UUID;
    v_claim    claimius.claim;
    v_row      claimius.code;
BEGIN
    IF p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'insert_code: the hash must be 64 lowercase hex characters' USING ERRCODE = '22023';
    END IF;
    IF p_starts_at IS NOT NULL AND p_ends_at IS NOT NULL AND p_ends_at <= p_starts_at THEN
        RAISE EXCEPTION 'insert_code: ends_at must follow starts_at' USING ERRCODE = '22023';
    END IF;
    v_actor_uc := claimius._check_code_owner(p_claim_id, p_actor_user_id);

    SELECT * INTO v_claim FROM claimius.claim WHERE id = p_claim_id;
    INSERT INTO claimius.code (hash, kind, claim_id, object_id, object_type, data,
                               starts_at, ends_at, count, sa_owner_id, sa_created_by)
    VALUES (p_hash, p_kind, p_claim_id, p_object_id, p_object_type, coalesce(p_data, '{}'::JSONB),
            p_starts_at, p_ends_at, coalesce(p_count, 0), v_claim.sa_owner_id, v_actor_uc)
    RETURNING * INTO v_row;

    PERFORM claimius.insert_audit('insert code', 'create', 'claimius.claim', v_row.claim_id,
                                  v_claim.sa_owner_id, v_actor_uc,
                                  format('%s code %s on claim %s', p_kind, v_row.id, p_claim_id));

    RETURN jsonb_build_object('code', to_jsonb(v_row));
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.insert_code(UUID, UUID, TEXT, TEXT, UUID, TEXT, JSONB, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER) IS 'The local write of a disciple running without a prophet: stores a code by the SHA-256 of its value under the grant by which the actor owns the claim. A deployed disciple routes the write to the prophet. Raises as the prophet does. Returns code.';

GRANT EXECUTE ON FUNCTION claimius.insert_code(UUID, UUID, TEXT, TEXT, UUID, TEXT, JSONB, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER)
    TO claimius_disciple_client;

CREATE OR REPLACE FUNCTION claimius.delete_code(
    p_actor_user_id UUID,
    p_code_id       UUID
) RETURNS JSONB AS $$
DECLARE
    v_row      claimius.code;
    v_actor_uc UUID;
BEGIN
    SELECT * INTO v_row FROM claimius.code WHERE id = p_code_id AND sa_deleted_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'code % not found', p_code_id USING ERRCODE = 'P0404';
    END IF;
    v_actor_uc := claimius._check_code_owner(v_row.claim_id, p_actor_user_id);

    UPDATE claimius.code SET revoked_at = coalesce(revoked_at, now())
     WHERE id = p_code_id
    RETURNING * INTO v_row;

    PERFORM claimius.insert_audit('revoke code', 'delete', 'claimius.claim', v_row.claim_id,
                                  v_row.sa_owner_id, v_actor_uc,
                                  format('%s code %s on claim %s', v_row.kind, v_row.id, v_row.claim_id));

    RETURN jsonb_build_object('code', to_jsonb(v_row));
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.delete_code(UUID, UUID) IS 'The local revoke of a disciple running without a prophet: sets revoked_at. A deployed disciple routes the revoke to the prophet. Returns code.';

GRANT EXECUTE ON FUNCTION claimius.delete_code(UUID, UUID)
    TO claimius_disciple_client;

CREATE OR REPLACE FUNCTION claimius.get_codes(
    p_claim_id UUID
) RETURNS SETOF claimius.code AS $$
    SELECT *
    FROM claimius.code
    WHERE claim_id = p_claim_id
      AND sa_deleted_at IS NULL
    ORDER BY sa_created_at DESC, id
$$ LANGUAGE sql STABLE;

COMMENT ON FUNCTION claimius.get_codes(UUID) IS 'The codes of one claim, revoked ones included, newest first. The caller checks the reader owns the claim.';

GRANT EXECUTE ON FUNCTION claimius.get_codes(UUID)
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.get_public_claims()
    RETURNS TABLE (
                      claim_id    UUID,
                      options     JSONB,
                      starts_at   TIMESTAMPTZ,
                      ends_at     TIMESTAMPTZ,
                      object_type TEXT,
                      object_id   UUID,
                      inherits    BOOLEAN
                  ) AS $$
    SELECT c.id, uc.options, uc.starts_at, uc.ends_at, co.object_type, co.object_id, c.inherits AND co.inherits
    FROM claimius.user_claim uc
        JOIN claimius.claim c ON c.id = uc.claim_id AND c.sa_deleted_at IS NULL
        LEFT JOIN claimius.claim_object co
               ON co.claim_id = c.id
              AND co.sa_deleted_at IS NULL
              AND co.object_id IS NOT NULL
    WHERE uc.user_id = claimius.anonymous_user_id()
      AND uc.sa_deleted_at IS NULL
      AND (uc.ends_at IS NULL OR uc.ends_at > now())
    ORDER BY c.id, co.object_type, co.object_id
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = claimius, pg_temp;

COMMENT ON FUNCTION claimius.get_public_claims() IS 'Every claim the anonymous user, anonymous_user_id(), holds through a live grant not yet ended, one row per binding with an object, or one row with no object when it has none: the grant''s options and window and whether the binding cascades. The guard of smw.UserAuthMiddleware holds this in memory, loaded at sdb.Init and dropped on every claim, grant and binding event of the feed, to answer a request without a credential 401 at once when the app holds no public claim and to know which code and carriers to read. It decides no access: every check runs through get_access.';

GRANT EXECUTE ON FUNCTION claimius.get_public_claims()
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.get_code(
    p_hash TEXT
) RETURNS JSONB AS $$
    SELECT to_jsonb(c)
    FROM claimius.code c
    JOIN claimius.claim cl ON cl.id = c.claim_id AND cl.sa_deleted_at IS NULL
    WHERE c.hash = p_hash
      AND c.sa_deleted_at IS NULL
$$ LANGUAGE sql STABLE;

COMMENT ON FUNCTION claimius.get_code(TEXT) IS 'The code whose value hashes to p_hash as JSON, or NULL. Read by the guard of smw.UserAuthMiddleware, which checks the window, the count and revoked_at.';

GRANT EXECUTE ON FUNCTION claimius.get_code(TEXT)
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.update_code_used(
    p_hash TEXT
) RETURNS SETOF claimius.code AS $$
    UPDATE claimius.code
       SET used_count = used_count + 1
     WHERE hash = p_hash
       AND sa_deleted_at IS NULL
       AND revoked_at IS NULL
       AND (starts_at IS NULL OR starts_at <= now())
       AND (ends_at IS NULL OR ends_at > now())
       AND (count = 0 OR used_count < count)
    RETURNING *
$$ LANGUAGE sql;

COMMENT ON FUNCTION claimius.update_code_used(TEXT) IS 'The local use of a disciple running without a prophet: takes one use of a live code in one statement, no row when the code is unknown, revoked, outside its window or used up. A deployed disciple takes a counted use on the prophet.';

GRANT EXECUTE ON FUNCTION claimius.update_code_used(TEXT)
    TO claimius_disciple_client, claimius_reader;

CREATE OR REPLACE FUNCTION claimius.redeem_code(
    p_hash    TEXT,
    p_user_id UUID
) RETURNS JSONB AS $$
DECLARE
    v_code  claimius.code;
    v_grant claimius.user_claim;
BEGIN
    SELECT * INTO v_code FROM claimius.code
     WHERE hash = p_hash AND sa_deleted_at IS NULL
     FOR UPDATE;
    IF NOT FOUND OR v_code.kind <> 'invite' THEN
        RAISE EXCEPTION 'redeem_code: no invite code' USING ERRCODE = 'P0404';
    END IF;

    SELECT * INTO v_grant FROM claimius.user_claim
     WHERE claim_id = v_code.claim_id AND user_id = p_user_id AND sa_deleted_at IS NULL
     LIMIT 1;
    IF FOUND THEN
        RETURN jsonb_build_object('code', to_jsonb(v_code), 'user_claim', to_jsonb(v_grant) - 'txid');
    END IF;

    UPDATE claimius.code
       SET used_count = used_count + 1
     WHERE id = v_code.id
       AND revoked_at IS NULL
       AND (starts_at IS NULL OR starts_at <= now())
       AND (ends_at IS NULL OR ends_at > now())
       AND (count = 0 OR used_count < count)
    RETURNING * INTO v_code;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'redeem_code: the code is revoked, outside its window or used up' USING ERRCODE = 'P0403';
    END IF;

    v_grant := jsonb_populate_record(NULL::claimius.user_claim, claimius.insert_user_claim(
        p_claim_id      => v_code.claim_id,
        p_user_id       => p_user_id,
        p_sa_owner_id   => v_code.sa_owner_id,
        p_sa_created_by => v_code.sa_created_by,
        p_reason        => format('invite code %s', v_code.id),
        p_starts_at     => v_code.starts_at,
        p_ends_at       => v_code.ends_at
    ) -> 'user_claim');

    PERFORM claimius.insert_audit('redeem code', 'update', 'claimius.claim', v_code.claim_id,
                                  v_code.sa_owner_id, v_grant.id,
                                  format('invite code %s on claim %s redeemed by %s', v_code.id, v_code.claim_id, p_user_id));

    RETURN jsonb_build_object('code', to_jsonb(v_code), 'user_claim', to_jsonb(v_grant) - 'txid');
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.redeem_code(TEXT, UUID) IS 'The local redeem of a disciple running without a prophet, the same transaction as the prophet''s: locks the code, takes one use when it is live, grants its claim to the user under the creator''s grant with the code window, and audits the code id, never the value. A deployed disciple redeems on the prophet. Returns code and user_claim.';

GRANT EXECUTE ON FUNCTION claimius.redeem_code(TEXT, UUID)
    TO claimius_disciple_client;

DROP FUNCTION IF EXISTS claimius.get_guest_access(TEXT, UUID);
DROP FUNCTION IF EXISTS claimius.get_guest_access(TEXT, UUID, INTEGER);

CREATE OR REPLACE FUNCTION claimius.prune(p_settings JSONB)
    RETURNS BIGINT AS $$
DECLARE
    v_row     RECORD;
    v_n       BIGINT;
    v_deleted BIGINT := 0;
BEGIN
    UPDATE claimius.samna_user u
       SET sa_deleted_at = now()
      FROM claimius.guest_identity g
     WHERE g.user_id = u.user_id
       AND u.type = 'guest'
       AND u.sa_deleted_at IS NULL
       AND g.sa_deleted_at IS NULL
       AND g.ends_at < now();
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_deleted := v_deleted + v_n;
    UPDATE claimius.guest_identity
       SET sa_deleted_at = now()
     WHERE sa_deleted_at IS NULL
       AND ends_at < now();

    FOR v_row IN
        SELECT t.table_name, t.column_name,
               coalesce((p_settings ->> (t.table_name || '_days'))::INTEGER, (p_settings ->> (t.kind || '_days'))::INTEGER, t.days) AS days,
               coalesce((p_settings ->> (t.kind || '_size_mb'))::BIGINT, (p_settings ->> 'size_mb')::BIGINT, 4096) * 1024 * 1024 AS limit_bytes,
               CASE WHEN t.table_name = 'samna_user' THEN ' AND type = ''guest''' ELSE '' END AS home
        FROM (VALUES
            ('audit',        'sa_created_at', 'audit',        730),
            ('notification', 'closed_at',     'notification', 365),
            ('notification', 'sa_deleted_at', 'notification', 365),
            ('dpop_jti',     'expires_at',    'token',          7),
            ('samna_user',   'sa_deleted_at', 'log',          180),
            ('guest_identity', 'sa_deleted_at', 'log',          180)
        ) AS t (table_name, column_name, kind, days)
    LOOP
        CONTINUE WHEN v_row.days <= 0 OR pg_total_relation_size(('claimius.' || v_row.table_name)::REGCLASS) < v_row.limit_bytes;
        EXECUTE format('DELETE FROM claimius.%I WHERE %I < now() - make_interval(days => $1)%s', v_row.table_name, v_row.column_name, v_row.home)
            USING v_row.days;
        GET DIAGNOSTICS v_n = ROW_COUNT;
        v_deleted := v_deleted + v_n;
    END LOOP;
    IF to_regproc('public.prune') IS NOT NULL THEN
        EXECUTE 'SELECT public.prune($1)' INTO v_n USING p_settings;
        v_deleted := v_deleted + coalesce(v_n, 0);
    END IF;
    RETURN v_deleted;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.prune(JSONB) IS 'Retention. A guest user registered here whose guest_identity ends_at has passed is soft deleted first, with its guest_identity. Every runtime table belongs to a kind, audit, notification, token or log, and a soft deleted guest user ages out as log. p_settings sets days per table (<table>_days) or per kind (<kind>_days), and a size per kind (<kind>_size_mb) or for all (size_mb, 4096). A table under its size is left alone; over it, every row whose time column is older than its days is deleted, and 0 days leaves a table alone. A host with runtime tables of its own defines public.prune(JSONB) of the same shape, and it runs after.';

GRANT EXECUTE ON FUNCTION claimius.prune(JSONB)
    TO claimius_disciple_client;

CREATE OR REPLACE FUNCTION claimius.rate_limit_gcra(
    p_key    text,
    p_rate   double precision,
    p_burst  double precision,
    p_period double precision,
    p_cost   double precision
) RETURNS TABLE (
    allowed     boolean,
    remaining   integer,
    retry_after double precision,
    reset_after double precision
) AS $$
DECLARE
    v_emission     double precision := p_period / p_rate;
    v_increment    double precision := (p_period / p_rate) * p_cost;
    v_burst_offset double precision := (p_period / p_rate) * p_burst;
    v_now          double precision := extract(epoch from clock_timestamp());
    v_tat          double precision;
    v_new_tat      double precision;
    v_allow_at     double precision;
    v_diff         double precision;
    v_remaining    double precision;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext(p_key));

    SELECT extract(epoch from tat) INTO v_tat
    FROM claimius.rate_limit WHERE key = p_key;

    IF v_tat IS NULL THEN
        v_tat := v_now;
    END IF;
    v_tat := greatest(v_tat, v_now);

    v_new_tat := v_tat + v_increment;
    v_allow_at := v_new_tat - v_burst_offset;
    v_diff := v_now - v_allow_at;
    v_remaining := floor(v_diff / v_emission);

    IF v_remaining < 0 THEN
        allowed := false;
        remaining := 0;
        retry_after := -v_diff;
        reset_after := v_tat - v_now;
        RETURN NEXT;
        RETURN;
    END IF;

    reset_after := v_new_tat - v_now;
    IF reset_after > 0 THEN
        INSERT INTO claimius.rate_limit (key, tat)
        VALUES (p_key, to_timestamp(v_new_tat))
        ON CONFLICT (key) DO UPDATE SET tat = to_timestamp(v_new_tat);
    END IF;

    allowed := true;
    remaining := v_remaining::integer;
    retry_after := -1;
    RETURN NEXT;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION claimius.rate_limit_gcra(text, double precision, double precision, double precision, double precision) IS 'Generic cell rate limiter over the unlogged rate_limit table, serialized per key: advances the theoretical arrival time of p_key by p_cost at p_rate per p_period with a burst of p_burst, and returns whether the request is allowed, the requests remaining, and the seconds to retry and to reset.';

GRANT EXECUTE ON FUNCTION claimius.rate_limit_gcra(text, double precision, double precision, double precision, double precision)
    TO claimius_writer, claimius_reader;
