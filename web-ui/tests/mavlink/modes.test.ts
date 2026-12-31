import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  APM_COPTER_MODES, APM_PLANE_MODES, PX4_MODES, decodePx4CustomMode,
  encodePx4CustomMode, modeName,
} from '../../src/mavlink/modes.ts';

test('PX4 custom_mode encode/decode round-trip', () => {
  for (const mode of PX4_MODES) {
    const custom = encodePx4CustomMode(mode.main, mode.sub);
    assert.deepEqual(decodePx4CustomMode(custom), { main: mode.main, sub: mode.sub });
    assert.equal(modeName(12, custom, 2), mode.name);
  }
  // AUTO + LOITER (Hold) is the classic 0x03040000.
  assert.equal(encodePx4CustomMode(4, 3), 0x03040000);
  assert.equal(modeName(12, 0x03040000, 2), 'Hold');
  assert.equal(modeName(12, encodePx4CustomMode(3, 0), 2), 'Position');
  assert.equal(modeName(12, encodePx4CustomMode(4, 4), 1), 'Mission');
});

test('ArduPilot mode names by vehicle type', () => {
  assert.equal(APM_COPTER_MODES.GUIDED, 4);
  assert.equal(APM_COPTER_MODES.LOITER, 5);
  assert.equal(APM_PLANE_MODES.FBWA, 5);
  assert.equal(APM_PLANE_MODES.GUIDED, 15);
  assert.equal(modeName(3, 4, 2), 'GUIDED');   // quadrotor
  assert.equal(modeName(3, 5, 2), 'LOITER');
  assert.equal(modeName(3, 5, 1), 'FBWA');     // fixed wing
  assert.equal(modeName(3, 15, 1), 'GUIDED');
  assert.equal(modeName(3, 10, 10), 'AUTO');   // rover
  assert.equal(modeName(3, 19, 12), 'MANUAL'); // submarine
  assert.equal(modeName(3, 99, 2), 'Mode 99');
});
