-- Up to ten saves per account (shared/graces.ts SAVE_SLOTS), one weapon per class except the Mage
-- (shared/classes.ts WEAPON_CHOICES), and the boss's new name (shared/boss.ts BOSS_NAME).

-- The slot checks were written inline in 003_saves.sql, so their names were made up by Postgres. Find them by what
-- they check instead of guessing the names.
DO $$
DECLARE
    item record;
BEGIN
    FOR item IN
        SELECT con.conname, con.conrelid::regclass AS tbl
        FROM pg_constraint con
        WHERE con.contype = 'c'
          AND con.conrelid IN ('character_saves'::regclass, 'player_profiles'::regclass)
          AND pg_get_constraintdef(con.oid) ~ '\m(active_slot|slot)\M'
    LOOP
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', item.tbl, item.conname);
    END LOOP;
END $$;

ALTER TABLE character_saves ADD CONSTRAINT character_saves_slot_range CHECK (slot BETWEEN 1 AND 10);
ALTER TABLE player_profiles ADD CONSTRAINT player_profiles_active_slot_range CHECK (active_slot BETWEEN 1 AND 10);

-- A Juggernaut, Duelist or Ranger that started with a weapon its class no longer offers carries the class's one
-- weapon, variant 0. The server clamps on every load as well, so this only keeps the stored looks tidy.
UPDATE character_saves
SET appearance = jsonb_set(appearance, '{variant}', '0'::jsonb), updated_at = NOW()
WHERE class_id IN ('juggernaut', 'duelist', 'ranger')
  AND jsonb_typeof(appearance) = 'object'
  AND appearance ? 'variant'
  AND appearance -> 'variant' <> '0'::jsonb;

UPDATE achievements SET description = 'Help defeat Hartlof The Bull.' WHERE id = 'bull_slayer';
