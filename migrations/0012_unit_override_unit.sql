-- prism-control-plane 0012: an operator unit override now carries its unit (prism-control-plane#150).
--
-- WHY. `unit_micro_usd` was one integer with no unit; the unit came from the catalog. Video moved from
-- "request" to "second" in the same release. Left alone, an old per-request override (say 500000 for a
-- 5 s clip) would be read as 500000 per SECOND: a 5 to 15 times overcharge on every clip. Rolling the
-- catalog back would do the reverse. The unit is now stored beside the number and the meter refuses
-- an override whose unit differs from the catalog's.
--
-- Backfill: every existing override is stamped with the unit the catalog gave it until now.
-- Video overrides cannot be converted (the clip length they were priced for is not recorded), so
-- their rate is CLEARED. The row stays (token columns, note); the model falls back to the catalog
-- per-second rate. An operator who wants a different video rate sets it again with `unit: "second"`.
-- A NULL unit next to a non-NULL rate is refused at read time, so a row this file misses fails closed.

ALTER TABLE model_prices ADD COLUMN unit_micro_usd_unit TEXT;

UPDATE model_prices SET unit_micro_usd = NULL
 WHERE unit_micro_usd IS NOT NULL AND model_id IN (
  'google/veo-3.1',
  'google/veo-3.1-fast',
  'bytedance/seedance-2.0',
  'bytedance/seedance-2.0-fast',
  'bytedance/seedance-2.0-mini',
  'minimax/hailuo-2.3',
  'minimax/hailuo-2.3-fast',
  'xai/grok-imagine-video',
  'xai/grok-imagine-video-1.5-preview',
  'runwayml/gen-4.5',
  'alibaba/hh1-t2v',
  'alibaba/hh1-i2v',
  'alibaba/hh1.1-t2v',
  'alibaba/hh1.1-i2v',
  'alibaba/wan-2.7-i2v',
  'pixverse/v6',
  'pixverse/v5.6',
  'vidu/q3-pro',
  'vidu/q3-turbo'
 );

UPDATE model_prices SET unit_micro_usd_unit = 'audio_minute'
 WHERE unit_micro_usd IS NOT NULL AND model_id IN (
  '@cf/openai/whisper-large-v3-turbo',
  '@cf/openai/whisper',
  '@cf/deepgram/nova-3',
  '@cf/deepgram/flux'
 );

UPDATE model_prices SET unit_micro_usd_unit = 'k_characters'
 WHERE unit_micro_usd IS NOT NULL AND model_id IN (
  '@cf/deepgram/aura-2-en',
  '@cf/deepgram/aura-2-es'
 );

UPDATE model_prices SET unit_micro_usd_unit = 'request'
 WHERE unit_micro_usd IS NOT NULL AND unit_micro_usd_unit IS NULL;
