-- Tablanathas — activité des comptes, notes privées et statistiques mondiales Anathas.
-- Prérequis : migrations 001 à 012, en particulier user_scenario_player_settings.
-- Migration additive et réexécutable.

BEGIN;


CREATE OR REPLACE FUNCTION public.estimate_tech_sup_level(
  p_score numeric,
  p_population numeric,
  p_land_size numeric,
  p_agriculture_tech numeric,
  p_industry_tech numeric,
  p_commerce_tech numeric,
  p_wonder_score numeric DEFAULT 0,
  p_victories numeric DEFAULT 0,
  p_defeats numeric DEFAULT 0
) RETURNS numeric
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  WITH source AS (
    SELECT p_score AS actual_score, p_population AS population, p_land_size AS land_size,
           p_agriculture_tech AS agriculture_tech, p_industry_tech AS industry_tech,
           p_commerce_tech AS commerce_tech, COALESCE(p_wonder_score, 0) AS wonder_score,
           COALESCE(p_victories, 0) AS victories, COALESCE(p_defeats, 0) AS defeats
  ), base AS (
    SELECT source.*,
      GREATEST(0.5::numeric, 1::numeric + 0.025::numeric * (victories - defeats)) AS victory_defeat_ratio,
      GREATEST(0::numeric, 4000::numeric * (land_size - 270000::numeric))
        + 0.5::numeric * population
        + 600000::numeric * agriculture_tech
        + 1200000::numeric * industry_tech
        + 3000000::numeric * commerce_tech
        + 100000::numeric * wonder_score AS potential_without_tech_sup
    FROM source
  ), inverse AS (
    SELECT base.*,
      ((500000::numeric + 20000::numeric * POWER(actual_score * 1000::numeric, 0.25::numeric))
        / NULLIF(victory_defeat_ratio, 0)) AS potential_required_by_real_score
    FROM base
  ), estimate AS (
    SELECT inverse.*,
      ((potential_required_by_real_score - potential_without_tech_sup) / 10000000::numeric) AS inferred_tech_sup_raw
    FROM inverse
  ), candidates AS (
    SELECT estimate.*,
      GREATEST(0::numeric, FLOOR(inferred_tech_sup_raw)) AS lower_tech_sup_level,
      GREATEST(0::numeric, CEIL(inferred_tech_sup_raw)) AS upper_tech_sup_level
    FROM estimate
  ), candidate_scores AS (
    SELECT candidates.*,
      ROUND(GREATEST(1::numeric, POWER(GREATEST(1::numeric,
        (potential_without_tech_sup + 10000000::numeric * lower_tech_sup_level)
          * victory_defeat_ratio - 500000::numeric) / 20000::numeric, 4::numeric) / 1000::numeric)) AS lower_candidate_score,
      ROUND(GREATEST(1::numeric, POWER(GREATEST(1::numeric,
        (potential_without_tech_sup + 10000000::numeric * upper_tech_sup_level)
          * victory_defeat_ratio - 500000::numeric) / 20000::numeric, 4::numeric) / 1000::numeric)) AS upper_candidate_score
    FROM candidates
  ), chosen AS (
    SELECT candidate_scores.*,
      CASE WHEN ABS(lower_candidate_score - actual_score) <= ABS(upper_candidate_score - actual_score)
        THEN lower_tech_sup_level ELSE upper_tech_sup_level END AS tech_sup_level
    FROM candidate_scores
  )
  SELECT CASE
    WHEN actual_score IS NULL OR actual_score <= 0 OR population IS NULL OR land_size IS NULL
      OR agriculture_tech IS NULL OR industry_tech IS NULL OR commerce_tech IS NULL
    THEN NULL::numeric
    ELSE tech_sup_level
  END
  FROM chosen;
$$;

COMMENT ON FUNCTION public.estimate_tech_sup_level(numeric,numeric,numeric,numeric,numeric,numeric,numeric,numeric,numeric) IS
  'Estime le niveau technologique supérieur non ventilé à partir du score observé Anathas ; suit le même modèle que la fiche Détails.';

CREATE TABLE IF NOT EXISTS public.user_api_activity_daily (
  activity_date date NOT NULL,
  user_id bigint NOT NULL REFERENCES public.app_users(user_id) ON DELETE CASCADE,
  method text NOT NULL,
  route_key text NOT NULL,
  request_count bigint NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  error_count bigint NOT NULL DEFAULT 0 CHECK (error_count >= 0),
  db_statement_count bigint NOT NULL DEFAULT 0 CHECK (db_statement_count >= 0),
  analysis_request_count bigint NOT NULL DEFAULT 0 CHECK (analysis_request_count >= 0),
  duration_total_ms bigint NOT NULL DEFAULT 0 CHECK (duration_total_ms >= 0),
  duration_max_ms integer NOT NULL DEFAULT 0 CHECK (duration_max_ms >= 0),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (activity_date, user_id, method, route_key)
);

CREATE INDEX IF NOT EXISTS idx_user_api_activity_user_date
  ON public.user_api_activity_daily(user_id, activity_date DESC);
CREATE INDEX IF NOT EXISTS idx_user_api_activity_date
  ON public.user_api_activity_daily(activity_date DESC);

COMMENT ON TABLE public.user_api_activity_daily IS
  'Agrégats journaliers des requêtes API authentifiées observées par Tablanathas. Ne représente pas les invocations de fichiers statiques ni les métriques CPU/facturation des fournisseurs.';

CREATE TABLE IF NOT EXISTS public.user_country_notes (
  user_id bigint NOT NULL REFERENCES public.app_users(user_id) ON DELETE CASCADE,
  game_id bigint NOT NULL REFERENCES public.games(game_id) ON DELETE CASCADE,
  player_id bigint NOT NULL REFERENCES public.players(player_id) ON DELETE CASCADE,
  note varchar(1000) NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, game_id, player_id),
  CONSTRAINT user_country_notes_length_check CHECK (char_length(note) <= 1000)
);

CREATE INDEX IF NOT EXISTS idx_user_country_notes_player
  ON public.user_country_notes(game_id, player_id);

COMMENT ON TABLE public.user_country_notes IS
  'Notes privées par utilisateur, partie et pays ; invisibles aux autres comptes.';

CREATE TABLE IF NOT EXISTS public.anathas_global_gem_stats (
  game_id bigint NOT NULL REFERENCES public.games(game_id) ON DELETE CASCADE,
  game_turn integer NOT NULL CHECK (game_turn >= 0),
  source_timestamp bigint,
  amethyst numeric(30, 6) DEFAULT 0,
  emerald numeric(30, 6) DEFAULT 0,
  onyx numeric(30, 6) DEFAULT 0,
  gold numeric(30, 6) DEFAULT 0,
  platinum numeric(30, 6) DEFAULT 0,
  ruby numeric(30, 6) DEFAULT 0,
  sapphire numeric(30, 6) DEFAULT 0,
  topaz numeric(30, 6) DEFAULT 0,
  captured_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, game_turn)
);

-- Rend la migration réexécutable même si une première version de la table
-- avait été créée avec des compteurs NOT NULL. Une valeur absente de l’API
-- reste NULL et ne doit pas être transformée en zéro.
ALTER TABLE public.anathas_global_gem_stats
  ALTER COLUMN amethyst DROP NOT NULL,
  ALTER COLUMN emerald DROP NOT NULL,
  ALTER COLUMN onyx DROP NOT NULL,
  ALTER COLUMN gold DROP NOT NULL,
  ALTER COLUMN platinum DROP NOT NULL,
  ALTER COLUMN ruby DROP NOT NULL,
  ALTER COLUMN sapphire DROP NOT NULL,
  ALTER COLUMN topaz DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_anathas_global_gem_stats_turn
  ON public.anathas_global_gem_stats(game_turn DESC);

INSERT INTO public.schema_migrations(migration_id)
VALUES ('013_world_analytics_user_activity_notes')
ON CONFLICT (migration_id) DO NOTHING;

COMMIT;
