-- ============================================================================
-- Tablanathas — mise à niveau de la BASE DE DÉVELOPPEMENT
-- Cible : structure_dev.sql fourni le 07/11/2026 (schéma déjà au niveau 011).
-- Référence applicative : archive Tablanathas mise à jour avec la migration 012.
--
-- À exécuter sur DEV uniquement, après sauvegarde.
-- Ce script ne supprime aucune table, aucune capture et aucune donnée historique.
-- Il est réexécutable : les tables, colonnes, index et lignes de migration utilisent
-- IF NOT EXISTS / ON CONFLICT lorsque c'est approprié.
--
-- Écarts identifiés dans le dump DEV :
--   * schema_migrations absent ;
--   * anathas_snapshot_country_queue absente ;
--   * worker_lease_until absent de anathas_snapshot_runs ;
--   * user_scenario_player_settings absente (migration 012) ;
--   * v_player_dashboard et enforce_user_scenario_limit() antérieurs à la version
--     actuellement livrée.
--
-- Les objets du socle 001–011 sont déjà présents dans le dump. Les données de
-- configuration observées sont également au niveau 011 ; leurs valeurs ne sont
-- donc pas réinitialisées ici.
-- ============================================================================

BEGIN;

-- --------------------------------------------------------------------------
-- 0. Garde-fous : cette mise à niveau est prévue pour le schéma DEV fourni.
-- --------------------------------------------------------------------------
DO $preflight$
BEGIN
  IF to_regclass('public.games') IS NULL
     OR to_regclass('public.players') IS NULL
     OR to_regclass('public.player_turn_state') IS NULL
     OR to_regclass('public.app_users') IS NULL
     OR to_regclass('public.user_game_settings') IS NULL
     OR to_regclass('public.user_scenarios') IS NULL
     OR to_regclass('public.user_scenario_economic_parameters') IS NULL
     OR to_regclass('public.user_scenario_player_overrides') IS NULL
     OR to_regclass('public.game_players') IS NULL
     OR to_regclass('public.anathas_snapshot_runs') IS NULL
     OR to_regclass('public.anathas_country_snapshots') IS NULL THEN
    RAISE EXCEPTION
      'Schéma DEV inattendu : une ou plusieurs tables de base nécessaires sont absentes. Ne lance pas ce script sur une base vide ou sur un autre schéma.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'user_game_settings'
      AND column_name = 'population_in_economy_pct'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'user_scenario_economic_parameters'
      AND column_name = 'militarized_agro_industry_agriculture_population_pct'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'user_scenario_economic_parameters'
      AND column_name = 'population_allocation_model_version'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'user_scenario_player_overrides'
      AND column_name = 'budget_200_enabled'
  ) THEN
    RAISE EXCEPTION
      'Le schéma DEV ne présente pas les colonnes attendues au niveau 011. Vérifie les migrations précédentes avant de continuer.';
  END IF;
END;
$preflight$;

-- --------------------------------------------------------------------------
-- 1. Registre de migrations absent du dump DEV.
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  migration_id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- Le dump DEV contient déjà les structures et réglages du socle 001–011.
-- On reconstitue donc l'historique de version sans rejouer les migrations anciennes.
INSERT INTO public.schema_migrations (migration_id) VALUES
  ('001_core_schema'),
  ('002_multiuser'),
  ('003_anathas_snapshots'),
  ('004_extended_player_turn_state'),
  ('005_user_settings_and_scenario_limits'),
  ('006_budget_toggle'),
  ('007_economic_hypotheses'),
  ('008_zone_percentages'),
  ('009_roles'),
  ('010_zone_defaults_40_10_20_30'),
  ('011_economic_population_factor_and_presets')
ON CONFLICT (migration_id) DO NOTHING;

-- --------------------------------------------------------------------------
-- 2. Collecte Anathas par lots : bail de traitement + file persistante.
-- --------------------------------------------------------------------------
ALTER TABLE public.anathas_snapshot_runs
  ADD COLUMN IF NOT EXISTS worker_lease_until timestamptz;

-- Le worker utilise ON CONFLICT(schedule_key) pour empêcher deux captures
-- concurrentes du même créneau. La contrainte unique était déjà présente dans
-- le dump ; cet index défensif garantit le prérequis si elle a été recréée.
CREATE UNIQUE INDEX IF NOT EXISTS anathas_snapshot_runs_schedule_key_key
  ON public.anathas_snapshot_runs (schedule_key);

CREATE TABLE IF NOT EXISTS public.anathas_snapshot_country_queue (
  snapshot_id bigint NOT NULL
    REFERENCES public.anathas_snapshot_runs(snapshot_id) ON DELETE CASCADE,
  rank_order integer NOT NULL CHECK (rank_order >= 0),
  country_id text,
  country_name text,
  ranking jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'completed', 'failed')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  details_raw text,
  error_message text,
  next_attempt_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (snapshot_id, rank_order)
);

CREATE INDEX IF NOT EXISTS idx_anathas_snapshot_country_queue_work
  ON public.anathas_snapshot_country_queue(snapshot_id, status, rank_order);

CREATE INDEX IF NOT EXISTS idx_anathas_snapshot_country_queue_retry
  ON public.anathas_snapshot_country_queue(snapshot_id, next_attempt_at)
  WHERE status = 'failed';

COMMENT ON COLUMN public.anathas_snapshot_runs.worker_lease_until IS
  'Expiration du bail exclusif détenu par une invocation du worker Anathas.';

-- Les captures historiques déjà terminées n'ont pas besoin d'être converties
-- manuellement : le worker sait reconstruire la file depuis anathas_country_snapshots
-- lorsqu'il reprend une ancienne capture partielle.

-- --------------------------------------------------------------------------
-- 3. Verrouillage du quota de scénarios : alignement sur le backend actuel.
-- --------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_user_scenario_limit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    scenario_count integer;
BEGIN
    INSERT INTO public.user_game_settings (user_id, game_id)
    VALUES (NEW.user_id, NEW.game_id)
    ON CONFLICT (user_id, game_id) DO NOTHING;

    PERFORM 1
    FROM public.user_game_settings
    WHERE user_id = NEW.user_id AND game_id = NEW.game_id
    FOR UPDATE;

    SELECT count(*) INTO scenario_count
    FROM public.user_scenarios
    WHERE user_id = NEW.user_id AND game_id = NEW.game_id;

    IF scenario_count >= 20 THEN
        RAISE EXCEPTION 'Un utilisateur ne peut pas posséder plus de 20 scénarios par partie.'
          USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

-- Le trigger existe déjà dans le dump DEV. On le crée uniquement s'il manque.
DO $scenario_trigger$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.user_scenarios'::regclass
      AND tgname = 'trg_user_scenarios_limit'
      AND NOT tgisinternal
  ) THEN
    EXECUTE 'CREATE TRIGGER trg_user_scenarios_limit
      BEFORE INSERT ON public.user_scenarios
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_user_scenario_limit()';
  END IF;
END;
$scenario_trigger$;

-- --------------------------------------------------------------------------
-- 4. Vue partagée du dashboard : version actuelle du projet.
-- Les données brutes / snapshots ne sont pas modifiées.
-- --------------------------------------------------------------------------

CREATE OR REPLACE VIEW public.v_player_dashboard AS
 WITH base AS (
         SELECT p.player_id,
            p.player_name,
            s.game_id,
            g.current_turn AS current_game_turn,
            s.game_turn,
            s.seniority_turns,
            s.research_points,
            s.agriculture_tech,
            s.industry_tech,
            s.commerce_tech,
            s.population,
            s.education_primary_pct,
            s.education_secondary_pct,
            s.education_higher_pct,
            s.gms_multiplier,
            s.science_wonder_multiplier,
            s.research_funding_multiplier,
            s.gmh_multiplier,
            s.total_zones,
            prm.habitable_zones,
            prm.agricultural_zones,
            s.pollution,
            s.economic_wonder_multiplier,
            prm.budget_multiplier_200,
            (((((s.research_points - (20)::numeric) * (5)::numeric) + (s.agriculture_tech * (10)::numeric)) + (s.industry_tech * (20)::numeric)) + (s.commerce_tech * (30)::numeric)) AS total_tech_points,
            ((5000000)::numeric + ((s.gmh_multiplier * (prm.habitable_zones)::numeric) * (18000000)::numeric)) AS population_floor,
            (0.5 + ((prm.agricultural_zones)::numeric * 0.8)) AS agriculture_revenue_multiplier,
            LEAST((((2)::numeric * s.education_secondary_pct) / (100)::numeric), 1.2) AS industry_revenue_multiplier,
            LEAST((((5)::numeric * s.education_higher_pct) / (100)::numeric), 1.75) AS commerce_revenue_multiplier,
            round(((power(GREATEST(s.research_points, (0)::numeric), (4)::numeric) * power(GREATEST((((s.agriculture_tech * (10)::numeric) + (s.industry_tech * (20)::numeric)) + (s.commerce_tech * (30)::numeric)), (0)::numeric), 0.11)) / ('195000000'::bigint)::numeric), 9) AS research_budget_estimate_billion
           FROM (((public.player_turn_state s
             JOIN public.players p ON ((p.player_id = s.player_id)))
             JOIN public.games g ON ((g.game_id = s.game_id)))
             LEFT JOIN public.v_player_parameters prm ON (((prm.player_id = s.player_id) AND (prm.game_id = s.game_id) AND (prm.game_turn = s.game_turn))))
        ), tech AS (
         SELECT b.player_id,
            b.player_name,
            b.game_id,
            b.current_game_turn,
            b.game_turn,
            b.seniority_turns,
            b.research_points,
            b.agriculture_tech,
            b.industry_tech,
            b.commerce_tech,
            b.population,
            b.education_primary_pct,
            b.education_secondary_pct,
            b.education_higher_pct,
            b.gms_multiplier,
            b.science_wonder_multiplier,
            b.research_funding_multiplier,
            b.gmh_multiplier,
            b.total_zones,
            b.habitable_zones,
            b.agricultural_zones,
            b.pollution,
            b.economic_wonder_multiplier,
            b.budget_multiplier_200,
            b.total_tech_points,
            b.population_floor,
            b.agriculture_revenue_multiplier,
            b.industry_revenue_multiplier,
            b.commerce_revenue_multiplier,
            b.research_budget_estimate_billion,
            round((b.total_tech_points / (NULLIF(b.seniority_turns, 0))::numeric), 1) AS tech_profitability,
            ((round(((b.gms_multiplier * (b.education_primary_pct / (100)::numeric)) * ((1)::numeric + (power((b.population)::numeric, 0.4) / (120)::numeric)))) + round(((b.gms_multiplier * (b.education_secondary_pct / (100)::numeric)) * ((5)::numeric + (power((b.population)::numeric, 0.5) / (230)::numeric))))) + round(((b.gms_multiplier * (b.education_higher_pct / (100)::numeric)) * ((10)::numeric + (power((b.population)::numeric, 0.7) / (2050)::numeric))))) AS education_cost
           FROM base b
        ), tech2 AS (
         SELECT t.player_id,
            t.player_name,
            t.game_id,
            t.current_game_turn,
            t.game_turn,
            t.seniority_turns,
            t.research_points,
            t.agriculture_tech,
            t.industry_tech,
            t.commerce_tech,
            t.population,
            t.education_primary_pct,
            t.education_secondary_pct,
            t.education_higher_pct,
            t.gms_multiplier,
            t.science_wonder_multiplier,
            t.research_funding_multiplier,
            t.gmh_multiplier,
            t.total_zones,
            t.habitable_zones,
            t.agricultural_zones,
            t.pollution,
            t.economic_wonder_multiplier,
            t.budget_multiplier_200,
            t.total_tech_points,
            t.population_floor,
            t.agriculture_revenue_multiplier,
            t.industry_revenue_multiplier,
            t.commerce_revenue_multiplier,
            t.research_budget_estimate_billion,
            t.tech_profitability,
            t.education_cost,
            (((t.research_points * t.science_wonder_multiplier) * t.budget_multiplier_200) - t.education_cost) AS next_turn_tech_production,
            round(((t.total_tech_points + (((t.research_points * t.science_wonder_multiplier) * t.budget_multiplier_200) - t.education_cost)) / ((t.seniority_turns + 1))::numeric), 1) AS projected_profitability,
            ((1)::numeric - (t.pollution * 0.2)) AS agriculture_pollution_penalty,
            ((100)::numeric + (t.agriculture_tech * (6)::numeric)) AS agriculture_gross_per_capita,
            ((110)::numeric + ((35)::numeric * t.industry_tech)) AS industry_gross_per_capita,
            ((40)::numeric + ((30)::numeric * t.commerce_tech)) AS commerce_gross_per_capita
           FROM tech t
        ), economy AS (
         SELECT t2.player_id,
            t2.player_name,
            t2.game_id,
            t2.current_game_turn,
            t2.game_turn,
            t2.seniority_turns,
            t2.research_points,
            t2.agriculture_tech,
            t2.industry_tech,
            t2.commerce_tech,
            t2.population,
            t2.education_primary_pct,
            t2.education_secondary_pct,
            t2.education_higher_pct,
            t2.gms_multiplier,
            t2.science_wonder_multiplier,
            t2.research_funding_multiplier,
            t2.gmh_multiplier,
            t2.total_zones,
            t2.habitable_zones,
            t2.agricultural_zones,
            t2.pollution,
            t2.economic_wonder_multiplier,
            t2.budget_multiplier_200,
            t2.total_tech_points,
            t2.population_floor,
            t2.agriculture_revenue_multiplier,
            t2.industry_revenue_multiplier,
            t2.commerce_revenue_multiplier,
            t2.research_budget_estimate_billion,
            t2.tech_profitability,
            t2.education_cost,
            t2.next_turn_tech_production,
            t2.projected_profitability,
            t2.agriculture_pollution_penalty,
            t2.agriculture_gross_per_capita,
            t2.industry_gross_per_capita,
            t2.commerce_gross_per_capita,
            round((((t2.agriculture_pollution_penalty * t2.agriculture_gross_per_capita) * t2.agriculture_revenue_multiplier) * t2.economic_wonder_multiplier)) AS agriculture_net_per_capita,
            round(((t2.industry_gross_per_capita * t2.industry_revenue_multiplier) * t2.economic_wonder_multiplier)) AS industry_net_per_capita,
            round(((t2.commerce_gross_per_capita * t2.commerce_revenue_multiplier) * t2.economic_wonder_multiplier)) AS commerce_net_per_capita
           FROM tech2 t2
        ), economy2 AS (
         SELECT e.player_id,
            e.player_name,
            e.game_id,
            e.current_game_turn,
            e.game_turn,
            e.seniority_turns,
            e.research_points,
            e.agriculture_tech,
            e.industry_tech,
            e.commerce_tech,
            e.population,
            e.education_primary_pct,
            e.education_secondary_pct,
            e.education_higher_pct,
            e.gms_multiplier,
            e.science_wonder_multiplier,
            e.research_funding_multiplier,
            e.gmh_multiplier,
            e.total_zones,
            e.habitable_zones,
            e.agricultural_zones,
            e.pollution,
            e.economic_wonder_multiplier,
            e.budget_multiplier_200,
            e.total_tech_points,
            e.population_floor,
            e.agriculture_revenue_multiplier,
            e.industry_revenue_multiplier,
            e.commerce_revenue_multiplier,
            e.research_budget_estimate_billion,
            e.tech_profitability,
            e.education_cost,
            e.next_turn_tech_production,
            e.projected_profitability,
            e.agriculture_pollution_penalty,
            e.agriculture_gross_per_capita,
            e.industry_gross_per_capita,
            e.commerce_gross_per_capita,
            e.agriculture_net_per_capita,
            e.industry_net_per_capita,
            e.commerce_net_per_capita,
            round((((0.8 * (e.population)::numeric) * e.agriculture_net_per_capita) / (1000000000)::numeric), 1) AS agriculture_scenario_billion,
            round((((e.industry_net_per_capita * (e.population)::numeric) * 0.5) / (1000000000)::numeric), 1) AS industry_scenario_billion,
            round((((e.commerce_net_per_capita * (e.population)::numeric) * 0.6) / (1000000000)::numeric), 1) AS commerce_scenario_billion
           FROM economy e
        ), economy3 AS (
         SELECT e2.player_id,
            e2.player_name,
            e2.game_id,
            e2.current_game_turn,
            e2.game_turn,
            e2.seniority_turns,
            e2.research_points,
            e2.agriculture_tech,
            e2.industry_tech,
            e2.commerce_tech,
            e2.population,
            e2.education_primary_pct,
            e2.education_secondary_pct,
            e2.education_higher_pct,
            e2.gms_multiplier,
            e2.science_wonder_multiplier,
            e2.research_funding_multiplier,
            e2.gmh_multiplier,
            e2.total_zones,
            e2.habitable_zones,
            e2.agricultural_zones,
            e2.pollution,
            e2.economic_wonder_multiplier,
            e2.budget_multiplier_200,
            e2.total_tech_points,
            e2.population_floor,
            e2.agriculture_revenue_multiplier,
            e2.industry_revenue_multiplier,
            e2.commerce_revenue_multiplier,
            e2.research_budget_estimate_billion,
            e2.tech_profitability,
            e2.education_cost,
            e2.next_turn_tech_production,
            e2.projected_profitability,
            e2.agriculture_pollution_penalty,
            e2.agriculture_gross_per_capita,
            e2.industry_gross_per_capita,
            e2.commerce_gross_per_capita,
            e2.agriculture_net_per_capita,
            e2.industry_net_per_capita,
            e2.commerce_net_per_capita,
            e2.agriculture_scenario_billion,
            e2.industry_scenario_billion,
            e2.commerce_scenario_billion,
            round(((e2.agriculture_scenario_billion * 0.5) + (e2.industry_scenario_billion * 0.5)), 1) AS mixed_agriculture_industry_scenario_billion,
            NULL::numeric AS mixed_commerce_industry_scenario_billion,
            NULL::numeric AS military_mixed_scenario_billion
           FROM economy2 e2
        ), economy4 AS (
         SELECT e3.player_id,
            e3.player_name,
            e3.game_id,
            e3.current_game_turn,
            e3.game_turn,
            e3.seniority_turns,
            e3.research_points,
            e3.agriculture_tech,
            e3.industry_tech,
            e3.commerce_tech,
            e3.population,
            e3.education_primary_pct,
            e3.education_secondary_pct,
            e3.education_higher_pct,
            e3.gms_multiplier,
            e3.science_wonder_multiplier,
            e3.research_funding_multiplier,
            e3.gmh_multiplier,
            e3.total_zones,
            e3.habitable_zones,
            e3.agricultural_zones,
            e3.pollution,
            e3.economic_wonder_multiplier,
            e3.budget_multiplier_200,
            e3.total_tech_points,
            e3.population_floor,
            e3.agriculture_revenue_multiplier,
            e3.industry_revenue_multiplier,
            e3.commerce_revenue_multiplier,
            e3.research_budget_estimate_billion,
            e3.tech_profitability,
            e3.education_cost,
            e3.next_turn_tech_production,
            e3.projected_profitability,
            e3.agriculture_pollution_penalty,
            e3.agriculture_gross_per_capita,
            e3.industry_gross_per_capita,
            e3.commerce_gross_per_capita,
            e3.agriculture_net_per_capita,
            e3.industry_net_per_capita,
            e3.commerce_net_per_capita,
            e3.agriculture_scenario_billion,
            e3.industry_scenario_billion,
            e3.commerce_scenario_billion,
            e3.mixed_agriculture_industry_scenario_billion,
            e3.mixed_commerce_industry_scenario_billion,
            e3.military_mixed_scenario_billion,
            GREATEST(e3.commerce_scenario_billion, e3.mixed_agriculture_industry_scenario_billion, e3.industry_scenario_billion, e3.agriculture_scenario_billion) AS max_economic_potential_billion,
            ((e3.population)::numeric + ((e3.population_floor - (e3.population)::numeric) * 0.2)) AS population_after_20pct_floor_move
           FROM economy3 e3
        ), projection AS (
         SELECT e4.player_id,
            e4.player_name,
            e4.game_id,
            e4.current_game_turn,
            e4.game_turn,
            e4.seniority_turns,
            e4.research_points,
            e4.agriculture_tech,
            e4.industry_tech,
            e4.commerce_tech,
            e4.population,
            e4.education_primary_pct,
            e4.education_secondary_pct,
            e4.education_higher_pct,
            e4.gms_multiplier,
            e4.science_wonder_multiplier,
            e4.research_funding_multiplier,
            e4.gmh_multiplier,
            e4.total_zones,
            e4.habitable_zones,
            e4.agricultural_zones,
            e4.pollution,
            e4.economic_wonder_multiplier,
            e4.budget_multiplier_200,
            e4.total_tech_points,
            e4.population_floor,
            e4.agriculture_revenue_multiplier,
            e4.industry_revenue_multiplier,
            e4.commerce_revenue_multiplier,
            e4.research_budget_estimate_billion,
            e4.tech_profitability,
            e4.education_cost,
            e4.next_turn_tech_production,
            e4.projected_profitability,
            e4.agriculture_pollution_penalty,
            e4.agriculture_gross_per_capita,
            e4.industry_gross_per_capita,
            e4.commerce_gross_per_capita,
            e4.agriculture_net_per_capita,
            e4.industry_net_per_capita,
            e4.commerce_net_per_capita,
            e4.agriculture_scenario_billion,
            e4.industry_scenario_billion,
            e4.commerce_scenario_billion,
            e4.mixed_agriculture_industry_scenario_billion,
            e4.mixed_commerce_industry_scenario_billion,
            e4.military_mixed_scenario_billion,
            e4.max_economic_potential_billion,
            e4.population_after_20pct_floor_move,
            ((round(((e4.gms_multiplier * (e4.education_primary_pct / (100)::numeric)) * ((1)::numeric + (power(e4.population_after_20pct_floor_move, 0.4) / (120)::numeric)))) + round(((e4.gms_multiplier * (e4.education_secondary_pct / (100)::numeric)) * ((5)::numeric + (power(e4.population_after_20pct_floor_move, 0.5) / (230)::numeric))))) + round(((e4.gms_multiplier * (e4.education_higher_pct / (100)::numeric)) * ((10)::numeric + (power(e4.population_after_20pct_floor_move, 0.7) / (2050)::numeric))))) AS projected_education_cost
           FROM economy4 e4
        ), calculated AS (
         SELECT p.player_id,
            p.player_name,
            p.game_id,
            p.current_game_turn,
            p.game_turn,
            p.seniority_turns,
            p.research_points,
            p.agriculture_tech,
            p.industry_tech,
            p.commerce_tech,
            p.population,
            p.education_primary_pct,
            p.education_secondary_pct,
            p.education_higher_pct,
            p.gms_multiplier,
            p.science_wonder_multiplier,
            p.research_funding_multiplier,
            p.gmh_multiplier,
            p.total_zones,
            p.habitable_zones,
            p.agricultural_zones,
            p.pollution,
            p.economic_wonder_multiplier,
            p.budget_multiplier_200,
            p.total_tech_points,
            p.population_floor,
            p.agriculture_revenue_multiplier,
            p.industry_revenue_multiplier,
            p.commerce_revenue_multiplier,
            p.research_budget_estimate_billion,
            p.tech_profitability,
            p.education_cost,
            p.next_turn_tech_production,
            p.projected_profitability,
            p.agriculture_pollution_penalty,
            p.agriculture_gross_per_capita,
            p.industry_gross_per_capita,
            p.commerce_gross_per_capita,
            p.agriculture_net_per_capita,
            p.industry_net_per_capita,
            p.commerce_net_per_capita,
            p.agriculture_scenario_billion,
            p.industry_scenario_billion,
            p.commerce_scenario_billion,
            p.mixed_agriculture_industry_scenario_billion,
            p.mixed_commerce_industry_scenario_billion,
            p.military_mixed_scenario_billion,
            p.max_economic_potential_billion,
            p.population_after_20pct_floor_move,
            p.projected_education_cost,
            round(((p.total_tech_points + ((((((((p.research_points * p.science_wonder_multiplier) * p.budget_multiplier_200) - p.projected_education_cost) * CASE WHEN COALESCE(p.research_budget_estimate_billion, (0)::numeric) > (0)::numeric AND COALESCE(p.max_economic_potential_billion, (0)::numeric) >= (0)::numeric AND p.population > (0)::numeric THEN sqrt((GREATEST(COALESCE(p.max_economic_potential_billion, (0)::numeric), (0)::numeric) / p.research_budget_estimate_billion)) ELSE NULL::numeric END) * ((p.population)::numeric + ((p.population_floor - (p.population)::numeric) * 0.4))) / (NULLIF(p.population, 0))::numeric) * 0.5) * (10)::numeric)) / ((p.seniority_turns + 10))::numeric), 1) AS profitability_10_turns
           FROM projection p
        ), ranked AS (
         SELECT c.player_id,
            c.player_name,
            c.game_id,
            c.current_game_turn,
            c.game_turn,
            c.seniority_turns,
            c.research_points,
            c.agriculture_tech,
            c.industry_tech,
            c.commerce_tech,
            c.population,
            c.education_primary_pct,
            c.education_secondary_pct,
            c.education_higher_pct,
            c.gms_multiplier,
            c.science_wonder_multiplier,
            c.research_funding_multiplier,
            c.gmh_multiplier,
            c.total_zones,
            c.habitable_zones,
            c.agricultural_zones,
            c.pollution,
            c.economic_wonder_multiplier,
            c.budget_multiplier_200,
            c.total_tech_points,
            c.population_floor,
            c.agriculture_revenue_multiplier,
            c.industry_revenue_multiplier,
            c.commerce_revenue_multiplier,
            c.research_budget_estimate_billion,
            c.tech_profitability,
            c.education_cost,
            c.next_turn_tech_production,
            c.projected_profitability,
            c.agriculture_pollution_penalty,
            c.agriculture_gross_per_capita,
            c.industry_gross_per_capita,
            c.commerce_gross_per_capita,
            c.agriculture_net_per_capita,
            c.industry_net_per_capita,
            c.commerce_net_per_capita,
            c.agriculture_scenario_billion,
            c.industry_scenario_billion,
            c.commerce_scenario_billion,
            c.mixed_agriculture_industry_scenario_billion,
            c.mixed_commerce_industry_scenario_billion,
            c.military_mixed_scenario_billion,
            c.max_economic_potential_billion,
            c.population_after_20pct_floor_move,
            c.projected_education_cost,
            c.profitability_10_turns,
            CASE WHEN c.tech_profitability IS NULL THEN NULL::bigint
                 ELSE rank() OVER (PARTITION BY c.game_id, c.game_turn ORDER BY c.tech_profitability DESC NULLS LAST)
            END AS profitability_rank,
            CASE WHEN c.projected_profitability IS NULL THEN NULL::bigint
                 ELSE rank() OVER (PARTITION BY c.game_id, c.game_turn ORDER BY c.projected_profitability DESC NULLS LAST)
            END AS projected_profitability_rank,
            CASE WHEN c.profitability_10_turns IS NULL THEN NULL ELSE rank() OVER (PARTITION BY c.game_id, c.game_turn ORDER BY c.profitability_10_turns DESC NULLS LAST) END AS profitability_10_turn_rank,
            rank() OVER (PARTITION BY c.game_id, c.game_turn ORDER BY c.max_economic_potential_billion DESC) AS economic_potential_rank
           FROM calculated c
        ), with_best_scenario AS (
         SELECT r.player_id,
            r.player_name,
            r.game_id,
            r.current_game_turn,
            r.game_turn,
            r.seniority_turns,
            r.research_points,
            r.agriculture_tech,
            r.industry_tech,
            r.commerce_tech,
            r.population,
            r.education_primary_pct,
            r.education_secondary_pct,
            r.education_higher_pct,
            r.gms_multiplier,
            r.science_wonder_multiplier,
            r.research_funding_multiplier,
            r.gmh_multiplier,
            r.total_zones,
            r.habitable_zones,
            r.agricultural_zones,
            r.pollution,
            r.economic_wonder_multiplier,
            r.budget_multiplier_200,
            r.total_tech_points,
            r.population_floor,
            r.agriculture_revenue_multiplier,
            r.industry_revenue_multiplier,
            r.commerce_revenue_multiplier,
            r.research_budget_estimate_billion,
            r.tech_profitability,
            r.education_cost,
            r.next_turn_tech_production,
            r.projected_profitability,
            r.agriculture_pollution_penalty,
            r.agriculture_gross_per_capita,
            r.industry_gross_per_capita,
            r.commerce_gross_per_capita,
            r.agriculture_net_per_capita,
            r.industry_net_per_capita,
            r.commerce_net_per_capita,
            r.agriculture_scenario_billion,
            r.industry_scenario_billion,
            r.commerce_scenario_billion,
            r.mixed_agriculture_industry_scenario_billion,
            r.mixed_commerce_industry_scenario_billion,
            r.military_mixed_scenario_billion,
            r.max_economic_potential_billion,
            r.population_after_20pct_floor_move,
            r.projected_education_cost,
            r.profitability_10_turns,
            r.profitability_rank,
            r.projected_profitability_rank,
            r.profitability_10_turn_rank,
            r.economic_potential_rank,
                CASE
                    WHEN (r.commerce_scenario_billion = r.max_economic_potential_billion) THEN 'Commerce'::text
                    WHEN (r.mixed_agriculture_industry_scenario_billion = r.max_economic_potential_billion) THEN 'Agro-industrie (Agriculture + Industrie)'::text
                    WHEN (r.industry_scenario_billion = r.max_economic_potential_billion) THEN 'Industrie'::text
                    WHEN (r.agriculture_scenario_billion = r.max_economic_potential_billion) THEN 'Agriculture'::text
                    ELSE NULL::text
                END AS economic_best_scenario
           FROM ranked r
        )
 SELECT player_id,
    player_name,
    game_id,
    game_turn,
    current_game_turn,
    seniority_turns,
    budget_multiplier_200,
    research_points,
    agriculture_tech,
    industry_tech,
    commerce_tech,
    total_tech_points,
    tech_profitability,
    population,
    education_primary_pct,
    education_secondary_pct,
    education_higher_pct,
    gms_multiplier,
    education_cost,
    science_wonder_multiplier,
    research_funding_multiplier,
    next_turn_tech_production,
    projected_profitability,
    profitability_rank,
    projected_profitability_rank,
    gmh_multiplier,
    profitability_10_turns,
    profitability_10_turn_rank,
    total_zones,
    habitable_zones,
    population_floor,
    agricultural_zones,
    agriculture_revenue_multiplier,
    industry_revenue_multiplier,
    commerce_revenue_multiplier,
    research_budget_estimate_billion,
    pollution,
    economic_wonder_multiplier,
    agriculture_pollution_penalty,
    agriculture_gross_per_capita,
    agriculture_net_per_capita,
    agriculture_scenario_billion,
    industry_gross_per_capita,
    industry_net_per_capita,
    industry_scenario_billion,
    mixed_agriculture_industry_scenario_billion,
    commerce_gross_per_capita,
    commerce_net_per_capita,
    commerce_scenario_billion,
    mixed_commerce_industry_scenario_billion,
    military_mixed_scenario_billion,
    economic_best_scenario,
    max_economic_potential_billion,
    economic_potential_rank
   FROM with_best_scenario;

-- --------------------------------------------------------------------------
-- 5. Migration 012 : paramètres permanents par joueur et technologies sup.
-- Les derniers overrides historiques sont convertis en ratios de zones.
-- Les anciens overrides par tour sont conservés tels quels.
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_scenario_player_settings (
    scenario_id bigint NOT NULL,
    game_id bigint NOT NULL,
    player_id bigint NOT NULL,

    agricultural_zones_pct numeric(10,6) NOT NULL,
    habitable_zones_pct numeric(10,6) NOT NULL,
    industrial_zones_pct numeric(10,6) NOT NULL,
    commercial_zones_pct numeric(10,6) NOT NULL,

    budget_200_enabled boolean NOT NULL DEFAULT false,
    dense_residential_zones_enabled boolean NOT NULL DEFAULT true,
    social_integration_pact_enabled boolean NOT NULL DEFAULT false,
    reduced_holidays_enabled boolean NOT NULL DEFAULT false,
    forest_exploitation_enabled boolean NOT NULL DEFAULT false,
    industrial_zone_housing_enabled boolean NOT NULL DEFAULT false,

    tech_sup_cohesion_level integer NOT NULL DEFAULT 0,
    tech_sup_productivity_level integer NOT NULL DEFAULT 0,
    tech_sup_profit_level integer NOT NULL DEFAULT 0,

    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT user_scenario_player_settings_pkey
        PRIMARY KEY (scenario_id, game_id, player_id),
    CONSTRAINT user_scenario_player_settings_scenario_game_fkey
        FOREIGN KEY (scenario_id, game_id)
        REFERENCES public.user_scenarios(scenario_id, game_id) ON DELETE CASCADE,
    CONSTRAINT user_scenario_player_settings_membership_fkey
        FOREIGN KEY (game_id, player_id)
        REFERENCES public.game_players(game_id, player_id) ON DELETE CASCADE,
    CONSTRAINT chk_usps_zone_percentages CHECK (
        agricultural_zones_pct BETWEEN 0 AND 100
        AND habitable_zones_pct BETWEEN 0 AND 100
        AND industrial_zones_pct BETWEEN 0 AND 100
        AND commercial_zones_pct BETWEEN 0 AND 100
        AND agricultural_zones_pct + habitable_zones_pct
            + industrial_zones_pct + commercial_zones_pct <= 100.00001
    ),
    CONSTRAINT chk_usps_tech_sup_nonnegative CHECK (
        tech_sup_cohesion_level >= 0
        AND tech_sup_productivity_level >= 0
        AND tech_sup_profit_level >= 0
    )
);

CREATE INDEX IF NOT EXISTS idx_user_scenario_player_settings_player
    ON public.user_scenario_player_settings(game_id, player_id, scenario_id);

WITH latest_override AS (
    SELECT DISTINCT ON (o.scenario_id, o.game_id, o.player_id)
        o.scenario_id,
        o.game_id,
        o.player_id,
        o.agricultural_zones,
        o.habitable_zones,
        o.industrial_zones,
        o.commercial_zones,
        o.budget_200_enabled,
        o.dense_residential_zones_enabled,
        o.social_integration_pact_enabled,
        o.reduced_holidays_enabled,
        o.forest_exploitation_enabled,
        o.industrial_zone_housing_enabled,
        o.updated_at,
        CASE
          WHEN st.habitable_regions IS NOT NULL
            THEN GREATEST(FLOOR(GREATEST(st.habitable_regions::numeric, 0) / 20000), 0)
          ELSE GREATEST(COALESCE(st.total_zones, 0)::numeric, 0)
        END AS total_zones
    FROM public.user_scenario_player_overrides o
    LEFT JOIN public.player_turn_state st
      ON st.player_id = o.player_id
     AND st.game_id = o.game_id
     AND st.game_turn = o.base_game_turn
    ORDER BY o.scenario_id, o.game_id, o.player_id,
             o.base_game_turn DESC, o.updated_at DESC
)
INSERT INTO public.user_scenario_player_settings (
    scenario_id, game_id, player_id,
    agricultural_zones_pct, habitable_zones_pct, industrial_zones_pct, commercial_zones_pct,
    budget_200_enabled, dense_residential_zones_enabled, social_integration_pact_enabled,
    reduced_holidays_enabled, forest_exploitation_enabled, industrial_zone_housing_enabled,
    updated_at
)
SELECT
    o.scenario_id,
    o.game_id,
    o.player_id,
    CASE WHEN o.total_zones > 0
              AND o.agricultural_zones IS NOT NULL AND o.habitable_zones IS NOT NULL
              AND o.industrial_zones IS NOT NULL AND o.commercial_zones IS NOT NULL
         THEN 100::numeric * o.agricultural_zones / o.total_zones
         ELSE COALESCE(gs.default_agricultural_zones_pct, 10) END,
    CASE WHEN o.total_zones > 0
              AND o.agricultural_zones IS NOT NULL AND o.habitable_zones IS NOT NULL
              AND o.industrial_zones IS NOT NULL AND o.commercial_zones IS NOT NULL
         THEN 100::numeric * o.habitable_zones / o.total_zones
         ELSE COALESCE(gs.default_habitable_zones_pct, 40) END,
    CASE WHEN o.total_zones > 0
              AND o.agricultural_zones IS NOT NULL AND o.habitable_zones IS NOT NULL
              AND o.industrial_zones IS NOT NULL AND o.commercial_zones IS NOT NULL
         THEN 100::numeric * o.industrial_zones / o.total_zones
         ELSE COALESCE(gs.default_industrial_zones_pct, 20) END,
    CASE WHEN o.total_zones > 0
              AND o.agricultural_zones IS NOT NULL AND o.habitable_zones IS NOT NULL
              AND o.industrial_zones IS NOT NULL AND o.commercial_zones IS NOT NULL
         THEN 100::numeric * o.commercial_zones / o.total_zones
         ELSE COALESCE(gs.default_commercial_zones_pct, 30) END,
    COALESCE(o.budget_200_enabled, gs.default_budget_200_enabled, false),
    COALESCE(o.dense_residential_zones_enabled, gs.default_dense_residential_zones_enabled, true),
    COALESCE(o.social_integration_pact_enabled, gs.default_social_integration_pact_enabled, false),
    COALESCE(o.reduced_holidays_enabled, gs.default_reduced_holidays_enabled, false),
    COALESCE(o.forest_exploitation_enabled, gs.default_forest_exploitation_enabled, false),
    COALESCE(o.industrial_zone_housing_enabled, gs.default_industrial_zone_housing_enabled, false),
    COALESCE(o.updated_at, now())
FROM latest_override o
LEFT JOIN public.user_game_settings gs
  ON gs.user_id = (
       SELECT s.user_id FROM public.user_scenarios s
       WHERE s.scenario_id = o.scenario_id AND s.game_id = o.game_id
     )
 AND gs.game_id = o.game_id
ON CONFLICT (scenario_id, game_id, player_id) DO NOTHING;

INSERT INTO public.schema_migrations (migration_id)
VALUES ('012_persistent_player_settings_and_tech_sup')
ON CONFLICT (migration_id) DO NOTHING;

-- --------------------------------------------------------------------------
-- 6. Contrôles de fin : toute anomalie annule la transaction.
-- --------------------------------------------------------------------------
DO $postflight$
BEGIN
  IF to_regclass('public.anathas_snapshot_country_queue') IS NULL
     OR to_regclass('public.user_scenario_player_settings') IS NULL
     OR to_regclass('public.schema_migrations') IS NULL THEN
    RAISE EXCEPTION 'Mise à niveau incomplète : une table attendue est absente.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'anathas_snapshot_runs'
      AND column_name = 'worker_lease_until'
  ) THEN
    RAISE EXCEPTION 'Mise à niveau incomplète : worker_lease_until est absent.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.schema_migrations
    WHERE migration_id = '012_persistent_player_settings_and_tech_sup'
  ) THEN
    RAISE EXCEPTION 'Mise à niveau incomplète : migration 012 non enregistrée.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.user_scenarios'::regclass
      AND tgname = 'trg_user_scenarios_limit'
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Mise à niveau incomplète : trigger de limitation des scénarios absent.';
  END IF;
END;
$postflight$;

COMMIT;
