-- Tablanathas — paramètres permanents par joueur/scénario et niveaux de technologies supérieures.
-- À exécuter une seule fois sur une base existante après le schéma multiutilisateur / 011.
-- Migration additive : les anciens overrides par tour sont conservés et copiés vers
-- la nouvelle configuration persistante en prenant la dernière configuration connue.

BEGIN;

CREATE TABLE IF NOT EXISTS public.user_scenario_player_settings (
    scenario_id bigint NOT NULL,
    game_id bigint NOT NULL,
    player_id bigint NOT NULL,

    -- Répartition proportionnelle des zones. Les ratios sont appliqués au total de
    -- zones de chaque capture, plutôt que de conserver un nombre absolu par tour.
    agricultural_zones_pct numeric(10,6),
    habitable_zones_pct numeric(10,6),
    industrial_zones_pct numeric(10,6),
    commercial_zones_pct numeric(10,6),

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
        (agricultural_zones_pct IS NULL AND habitable_zones_pct IS NULL
          AND industrial_zones_pct IS NULL AND commercial_zones_pct IS NULL)
        OR
        (agricultural_zones_pct IS NOT NULL AND habitable_zones_pct IS NOT NULL
          AND industrial_zones_pct IS NOT NULL AND commercial_zones_pct IS NOT NULL
          AND agricultural_zones_pct BETWEEN 0 AND 100
          AND habitable_zones_pct BETWEEN 0 AND 100
          AND industrial_zones_pct BETWEEN 0 AND 100
          AND commercial_zones_pct BETWEEN 0 AND 100
          AND agricultural_zones_pct + habitable_zones_pct
              + industrial_zones_pct + commercial_zones_pct <= 100.00001)
    ),
    CONSTRAINT chk_usps_tech_sup_nonnegative CHECK (
        tech_sup_cohesion_level >= 0
        AND tech_sup_productivity_level >= 0
        AND tech_sup_profit_level >= 0
    )
);

ALTER TABLE public.user_scenario_player_settings
    ALTER COLUMN agricultural_zones_pct DROP NOT NULL,
    ALTER COLUMN habitable_zones_pct DROP NOT NULL,
    ALTER COLUMN industrial_zones_pct DROP NOT NULL,
    ALTER COLUMN commercial_zones_pct DROP NOT NULL;

ALTER TABLE public.user_scenario_player_settings
    DROP CONSTRAINT IF EXISTS chk_usps_zone_percentages;
ALTER TABLE public.user_scenario_player_settings
    ADD CONSTRAINT chk_usps_zone_percentages CHECK (
        (agricultural_zones_pct IS NULL AND habitable_zones_pct IS NULL
          AND industrial_zones_pct IS NULL AND commercial_zones_pct IS NULL)
        OR
        (agricultural_zones_pct IS NOT NULL AND habitable_zones_pct IS NOT NULL
          AND industrial_zones_pct IS NOT NULL AND commercial_zones_pct IS NOT NULL
          AND agricultural_zones_pct BETWEEN 0 AND 100
          AND habitable_zones_pct BETWEEN 0 AND 100
          AND industrial_zones_pct BETWEEN 0 AND 100
          AND commercial_zones_pct BETWEEN 0 AND 100
          AND agricultural_zones_pct + habitable_zones_pct
              + industrial_zones_pct + commercial_zones_pct <= 100.00001)
    );


COMMENT ON COLUMN public.user_scenario_player_settings.agricultural_zones_pct IS
    'Ratio local des zones agricoles ; NULL signifie hériter du ratio global Config.';
COMMENT ON COLUMN public.user_scenario_player_settings.habitable_zones_pct IS
    'Ratio local des zones habitables ; NULL signifie hériter du ratio global Config.';
COMMENT ON COLUMN public.user_scenario_player_settings.industrial_zones_pct IS
    'Ratio local des zones industrielles ; NULL signifie hériter du ratio global Config.';
COMMENT ON COLUMN public.user_scenario_player_settings.commercial_zones_pct IS
    'Ratio local des zones commerciales ; NULL signifie hériter du ratio global Config.';

CREATE INDEX IF NOT EXISTS idx_user_scenario_player_settings_player
    ON public.user_scenario_player_settings(game_id, player_id, scenario_id);

-- Reprise des derniers paramètres saisis dans l'ancienne interface, sans écraser
-- une configuration persistante qui aurait déjà été créée.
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
         ELSE NULL END,
    CASE WHEN o.total_zones > 0
              AND o.agricultural_zones IS NOT NULL AND o.habitable_zones IS NOT NULL
              AND o.industrial_zones IS NOT NULL AND o.commercial_zones IS NOT NULL
         THEN 100::numeric * o.habitable_zones / o.total_zones
         ELSE NULL END,
    CASE WHEN o.total_zones > 0
              AND o.agricultural_zones IS NOT NULL AND o.habitable_zones IS NOT NULL
              AND o.industrial_zones IS NOT NULL AND o.commercial_zones IS NOT NULL
         THEN 100::numeric * o.industrial_zones / o.total_zones
         ELSE NULL END,
    CASE WHEN o.total_zones > 0
              AND o.agricultural_zones IS NOT NULL AND o.habitable_zones IS NOT NULL
              AND o.industrial_zones IS NOT NULL AND o.commercial_zones IS NOT NULL
         THEN 100::numeric * o.commercial_zones / o.total_zones
         ELSE NULL END,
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

INSERT INTO public.schema_migrations(migration_id)
VALUES ('012_persistent_player_settings_and_tech_sup')
ON CONFLICT (migration_id) DO NOTHING;

COMMIT;
