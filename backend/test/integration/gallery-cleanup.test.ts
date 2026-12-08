import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync, rmSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testApp } from '../helpers/test-app';

test('galería: limpieza segura entre escritores concurrentes', { timeout: 30_000 }, async t => {
  const { db } = await testApp(t);
  const { ExperienceController } = await import('../../dist/modules/experience/experience.js');
  const root = mkdtempSync(join(tmpdir(), 'gallery-test-'));
  const directory = join(root, 'uploads');
  mkdirSync(directory);
  const previous = process.env.UPLOAD_DIR;
  process.env.UPLOAD_DIR = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const file = () => `${randomUUID()}.webp`;
  const a = file(), b = file(), unused = file(), link = file(), folder = file();
  for (const name of [a, b, unused]) writeFileSync(join(directory, name), 'image');
  const outside = join(root, 'outside.webp');
  writeFileSync(outside, 'outside');
  symlinkSync(outside, join(directory, link));
  mkdirSync(join(directory, folder));
  const content = (files: string[]) => ({ address: '', about: '', cancellationPolicy: '', privacyPolicy: '', faqs: [],
    gallery: files.map(name => ({ url: `/api/public/images/${name}`, caption: '' })) });
  const controller = new ExperienceController(db);
  await controller.content(content([a, b]));

  // Pause writer A after its commit, before cleanup; B restores a using another
  // controller/transaction. This exercises the actual PostgreSQL locking path.
  let resume!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const paused = new Promise<void>(resolve => { entered = resolve; });
  let transactions = 0;
  const delayedDb = new Proxy(db, { get(target, key) {
    if (key === '$transaction') return async (fn: any) => {
      if (++transactions === 2) { entered(); await gate; }
      return target.$transaction(fn);
    };
    return Reflect.get(target, key);
  } });
  const removing = new ExperienceController(delayedDb).content(content([b]));
  await paused;
  try { await controller.content(content([a, b])); } finally { resume(); }
  await removing;
  assert(existsSync(join(directory, a)), 'la referencia restaurada sobrevive');
  await controller.content(content([b]));
  assert(!existsSync(join(directory, a)));
  await assert.rejects(controller.content(content([a, b])), /ya no está disponible/);
  assert.deepEqual((await db.siteContent.findUniqueOrThrow({ where: { id: 1 } })).gallery, content([b]).gallery);

  // A failed transaction must leave files referenced by the old content intact.
  const failingDb = new Proxy(db, { get(target, key) {
    if (key === '$transaction') return async (fn: any) => target.$transaction(async tx => {
      await fn(tx);
      throw new Error('simulated rollback');
    });
    return Reflect.get(target, key);
  } });
  await assert.rejects(new ExperienceController(failingDb).content(content([])), /simulated rollback/);
  assert(existsSync(join(directory, b)));

  // Legacy/malformed references must not expand the deletion scope.
  await db.siteContent.update({ where: { id: 1 }, data: { gallery: [
    ...content([b, link, folder, '../outside.webp', '%2e%2e%2foutside.webp']).gallery,
    { url: `https://example.com/api/public/images/${unused}`, caption: '' },
    { url: `/api/public/images/${unused}?query=1`, caption: '' },
    null, { url: 42 },
  ] } });
  await controller.content(content([]));
  assert(!existsSync(join(directory, b)));
  for (const path of [outside, join(directory, unused), join(directory, link), join(directory, folder)]) assert(existsSync(path), path);
  await assert.rejects(controller.content(content([link])), /ya no está disponible/);
  await assert.rejects(controller.content(content([folder])), /ya no está disponible/);
});
