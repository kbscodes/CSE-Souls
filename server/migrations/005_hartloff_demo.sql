-- The classroom demo: a small woods map with new grace ids (101 to 109) and the bull boss renamed CSE Hartloff.
UPDATE achievements SET description = 'Help defeat CSE Hartloff.' WHERE id = 'bull_slayer';

-- Graces from the old, larger map no longer exist.
DELETE FROM discovered_graces WHERE grace_id NOT IN (101, 102, 103, 104, 105, 106, 107, 108, 109);

UPDATE character_saves SET respawn_grace = NULL
WHERE respawn_grace IS NOT NULL AND respawn_grace NOT IN (101, 102, 103, 104, 105, 106, 107, 108, 109);
