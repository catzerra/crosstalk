// Channels: named groups of rooms in the sidebar.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Store } from '../lib/store.js';
import { Mcp } from '../lib/mcp.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-chan-'));
let n = 0;
const check = (name, fn) => {
  fn();
  n++;
  console.log(`  ok  ${name}`);
};

const s = new Store(dir);
const d = s.createChannel('The Descent');
const v = s.createChannel('  The   Veil ');
check('creates channels with ids and order', () => {
  assert.deepEqual(d, { id: 'the-descent', name: 'The Descent' });
  assert.deepEqual(s.listChannels().map((c) => c.name), ['The Descent', 'The Veil']);
});
check('refuses a duplicate or empty name', () => {
  assert.throws(() => s.createChannel('the descent'));
  assert.throws(() => s.createChannel('  '));
});
s.ensureRoom('descent-map', 'Map');
s.setRoomChannel('descent-map', d.id);
s.setRoomChannel('veil-world', v.id);
check('rooms carry their channel', () => {
  const rooms = Object.fromEntries(s.listRooms().map((r) => [r.name, r.channel]));
  assert.equal(rooms['descent-map'], 'the-descent');
  assert.equal(rooms['veil-world'], 'the-veil');
  assert.equal(rooms.general, null);
  assert.throws(() => s.setRoomChannel('descent-map', 'nope'));
  assert.throws(() => s.setRoomChannel('dm:a|b', d.id));
});
check('reorders and renames', () => {
  s.moveChannel(v.id, -1);
  assert.deepEqual(s.listChannels().map((c) => c.id), ['the-veil', 'the-descent']);
  s.renameChannel(v.id, 'Veil Oath');
  assert.equal(s.listChannels()[0].name, 'Veil Oath');
});
check('deleting a channel keeps its rooms', () => {
  s.deleteChannel(v.id);
  const r = s.listRooms().find((x) => x.name === 'veil-world');
  assert.ok(r);
  assert.equal(r.channel, null);
});
s.saveNow();
check('channels survive a restart', () => {
  const again = new Store(dir);
  assert.deepEqual(again.listChannels().map((c) => c.id), ['the-descent']);
  assert.equal(again.listRooms().find((x) => x.name === 'descent-map').channel, 'the-descent');
});

check('private rooms and shared channels: store access and agent tools', () => {
  const p = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'ct-priv-')));
  p.ownerOf = (n) => (n === 'kim-helper' ? 'kim' : null);
  p.ensureRoom('vault', '', 'kim');
  p.setRoomAccess('vault', { private: true, members: ['lee', 'claude'] });
  assert.equal(p.roomAccess('vault', 'kim'), true);
  assert.equal(p.roomAccess('vault', 'kim-helper'), true, "an owner's agent comes along");
  assert.equal(p.roomAccess('vault', 'lee'), true);
  assert.equal(p.roomAccess('vault', 'codex'), false);
  assert.throws(() => p.setRoomAccess('general', { private: true }));
  const c = p.createChannel('Secret game', 'kim');
  p.setChannelAccess(c.id, { private: true, members: ['lee'] });
  p.ensureRoom('lore', '', 'lee');
  p.setRoomChannel('lore', c.id);
  assert.equal(p.roomAccess('lore', 'codex'), false, 'a shared channel hides its rooms');
  assert.equal(p.isPrivate('lore'), true);
  const m = p.post({ room: 'vault', from: 'kim', text: 'hidden' });
  assert.equal(p.canSee(m, 'codex'), false);
  assert.equal(p.canSee(m, 'claude'), true);
  // MCP agents: not listed -> the room is invisible and refused.
  const mcp = new Mcp(p, { version: 't', reserved: () => new Set() });
  assert.ok(!mcp.tool_list_rooms({}, { name: 'codex' }).includes('vault'));
  assert.ok(mcp.tool_list_rooms({}, { name: 'claude' }).includes('#vault [private]'));
  assert.throws(() => mcp.tool_send_message({ room: 'vault', text: 'hi' }, { name: 'codex' }));
  assert.throws(() => mcp.tool_create_room({ name: 'vault', topic: 'mine' }, { name: 'codex' }));
  p.leaveRoom('vault', 'lee');
  assert.equal(p.roomAccess('vault', 'lee'), false);
});

fs.rmSync(dir, { recursive: true, force: true });
console.log(`channels: all ${n} checks passed`);
