import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { REPO_ROOT } from '../packages/shared/src/env.js';

const SRC_SLUG = '_verify_tpl_src';
const DEST_SLUG = '_verify_tpl_dest';
const TPL_SLUG = '_verify_tpl_theme';

const SRC_DIR = path.join(REPO_ROOT, 'projects', SRC_SLUG);
const DEST_DIR = path.join(REPO_ROOT, 'projects', DEST_SLUG);
const TPL_DIR = path.join(REPO_ROOT, 'templates', TPL_SLUG);
const TPL_COPY_SLUG = '_verify_tpl_theme_copy';
const TPL_COPY_DIR = path.join(REPO_ROOT, 'templates', TPL_COPY_SLUG);

// Valid 1x1 PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function parseJsonText(res: any) {
  const textBlock = (res.content || []).find((c: any) => c.type === 'text');
  assert(textBlock, 'Expected text content block in MCP tool response');
  return JSON.parse(textBlock.text);
}

async function main() {
  fs.rmSync(SRC_DIR, { recursive: true, force: true });
  fs.rmSync(DEST_DIR, { recursive: true, force: true });
  fs.rmSync(TPL_DIR, { recursive: true, force: true });
  fs.rmSync(TPL_COPY_DIR, { recursive: true, force: true });

  const serverEntry = path.join(REPO_ROOT, 'packages', 'mcp-server', 'dist', 'index.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry, '--stdio'],
    cwd: REPO_ROOT,
  });
  const client = new Client({ name: 'verify-templates-client', version: '0.1.0' });

  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    for (const name of ['template_list', 'template_get', 'template_save', 'template_delete']) {
      assert(tools.includes(name), `Missing MCP tool: ${name}`);
    }

    // 1. Seed source project
    const createSrc = parseJsonText(
      await client.callTool({
        name: 'project_create',
        arguments: {
          slug: SRC_SLUG,
          title: 'Template Source Film',
          aspect: '9:16',
          fps: 30,
          defaultEngine: 'CYCLES',
        },
      }),
    );
    assert.equal(createSrc.ok, true);
    assert.equal(createSrc.artDirection.mode, 'original');
    assert.equal(createSrc.project.template, undefined);
    const concept = {
      concept:'Counter', setting:'Restaurant', palette:'Tomato', typography:'Painted',
      materials:'Cardboard', lighting:'Daylight', camera:'Tracking', motion:'Hinges',
      sound:'Rustle', demonstration:'Open boxes', rationale:'Show physical size',
    };
    const review = parseJsonText(await client.callTool({
      name:'direction_review',
      arguments:{concepts:[concept,{...concept,concept:'Arcade'}, {...concept,concept:'Picnic'}]},
    }));
    assert.equal(review.comparisons.length,3);
    assert(review.comparisons[1].overlaps.some((m:any)=>m.slug==='candidate 1' && m.fields.includes('camera')));
    const conflict = await client.callTool({name:'project_create', arguments:{
      title:'Conflict',slug:DEST_SLUG,template:TPL_SLUG,direction:concept,
    }});
    assert(conflict.isError);
    assert(!fs.existsSync(DEST_DIR));

    await client.callTool({
      name: 'asset_import',
      arguments: {
        slug: SRC_SLUG,
        destRelativePath: 'assets/palette.py',
        content: 'PRIMARY = "#46e6ff"\nSECONDARY = "#f5b94a"\n',
      },
    });
    await client.callTool({
      name: 'shot_write',
      arguments: {
        slug: SRC_SLUG,
        relativePath: 'shots/ov_title/index.html',
        content: '<!doctype html><html><body><h1>Template Ref</h1></body></html>\n',
      },
    });
    await client.callTool({
      name: 'asset_import',
      arguments: {
        slug: SRC_SLUG,
        destRelativePath: 'PLAN.md',
        content: '# Series Plan\nHook -> Visual metaphor -> Punchline.\n',
      },
    });
    fs.writeFileSync(path.join(SRC_DIR, 'assets', 'video.mp4'), Buffer.from('not-allowed'));
    fs.writeFileSync(path.join(SRC_DIR, 'assets', 'poster.png'), TINY_PNG);

    // 2. Reject binary .mp4 and path traversal in template_save
    const badBinaryRes: any = await client.callTool({
      name: 'template_save',
      arguments: {
        templateSlug: TPL_SLUG,
        name: 'Bad Theme',
        description: 'Should reject mp4',
        sourceProjectSlug: SRC_SLUG,
        assetFiles: ['assets/video.mp4'],
      },
    });
    assert.equal(badBinaryRes.isError, true, 'template_save must reject binary .mp4 assets');

    const badTraversalRes: any = await client.callTool({
      name: 'template_save',
      arguments: {
        templateSlug: TPL_SLUG,
        name: 'Bad Traversal',
        description: 'Should reject traversal',
        sourceProjectSlug: SRC_SLUG,
        referenceFiles: ['../outside.txt'],
      },
    });
    assert.equal(badTraversalRes.isError, true, 'template_save must reject path traversal');

    // 2b. Forbidden folders are matched case-insensitively (Windows/macOS resolve .MONTAGE to .montage)
    const badCaseRes: any = await client.callTool({
      name: 'template_save',
      arguments: {
        templateSlug: TPL_SLUG,
        name: 'Bad Case',
        description: 'Should reject .MONTAGE',
        sourceProjectSlug: SRC_SLUG,
        referenceFiles: ['.MONTAGE/notes.json'],
      },
    });
    assert.equal(badCaseRes.isError, true, 'template_save must reject .MONTAGE/ regardless of case');

    // 2c. Preview must be a real PNG: wrong extension and PNG-named non-PNG are both refused
    fs.writeFileSync(path.join(SRC_DIR, 'assets', 'fake.png'), 'not a png');
    for (const previewImagePath of ['PLAN.md', 'assets/fake.png', path.join(SRC_DIR, 'project.json')]) {
      const badPreviewRes: any = await client.callTool({
        name: 'template_save',
        arguments: {
          templateSlug: TPL_SLUG,
          name: 'Bad Preview',
          description: 'Should reject non-PNG preview',
          sourceProjectSlug: SRC_SLUG,
          previewImagePath,
        },
      });
      assert.equal(badPreviewRes.isError, true, `template_save must reject non-PNG preview ${previewImagePath}`);
    }
    assert.equal(fs.existsSync(TPL_DIR), false, 'rejected saves must not create the template folder');

    // 2d. Aspect override derives matching dimensions; binary assets are listed, not inlined as text
    fs.writeFileSync(path.join(SRC_DIR, 'assets', 'font.ttf'), Buffer.from([0, 1, 0, 0, 0xff, 0xfe, 0x80, 0x81]));
    const wideSave = parseJsonText(
      await client.callTool({
        name: 'template_save',
        arguments: {
          templateSlug: TPL_SLUG,
          name: 'Wide Variant',
          description: 'Landscape variant of a portrait project',
          sourceProjectSlug: SRC_SLUG,
          format: { aspect: '16:9' },
          assetFiles: ['assets/font.ttf'],
          previewImagePath: 'assets/poster.png',
        },
      }),
    );
    assert.equal(wideSave.ok, true);
    const wideGet = parseJsonText(
      await client.callTool({ name: 'template_get', arguments: { templateSlug: TPL_SLUG, includeFiles: true } }),
    );
    assert.equal(wideGet.template.format.aspect, '16:9');
    assert.equal(wideGet.template.format.width, 1920);
    assert.equal(wideGet.template.format.height, 1080);
    assert.equal(wideGet.bundledFiles.length, 1);
    assert.equal(wideGet.bundledFiles[0].binary, true);
    assert.equal(wideGet.bundledFiles[0].content, undefined);
    assert.equal(wideGet.bundledFiles[0].bytes, 8);
    parseJsonText(await client.callTool({ name: 'template_delete', arguments: { templateSlug: TPL_SLUG } }));

    // 2e. Two different files that map to the same bundle path are refused, not silently dropped
    fs.writeFileSync(path.join(SRC_DIR, 'palette.py'), 'PRIMARY = "#000000"\n');
    const collideRes: any = await client.callTool({
      name: 'template_save',
      arguments: {
        templateSlug: TPL_SLUG,
        name: 'Collision',
        description: 'Should reject colliding asset paths',
        sourceProjectSlug: SRC_SLUG,
        assetFiles: ['palette.py', 'assets/palette.py'],
      },
    });
    assert.equal(collideRes.isError, true, 'template_save must reject colliding asset paths');
    assert(parseJsonText(collideRes).error.includes('collide'));
    fs.rmSync(path.join(SRC_DIR, 'palette.py'));

    // 2f. A malformed template stays visible in template_list and can still be deleted
    fs.mkdirSync(TPL_DIR, { recursive: true });
    fs.writeFileSync(path.join(TPL_DIR, 'template.json'), '{ "slug": ');
    const malformedList = parseJsonText(await client.callTool({ name: 'template_list', arguments: {} }));
    const malformedEntry = malformedList.templates.find((t: any) => t.slug === TPL_SLUG);
    assert(malformedEntry, 'Malformed template must still be listed');
    assert.equal(malformedEntry.malformed, true);
    const malformedDel = parseJsonText(await client.callTool({ name: 'template_delete', arguments: { templateSlug: TPL_SLUG } }));
    assert.equal(malformedDel.ok, true);
    assert.equal(fs.existsSync(TPL_DIR), false);

    // 3. Save valid template
    const saveRes = parseJsonText(
      await client.callTool({
        name: 'template_save',
        arguments: {
          templateSlug: TPL_SLUG,
          name: 'Vertical Explainer Theme',
          description: 'Reusable vertical science explainer theme',
          sourceProjectSlug: SRC_SLUG,
          visualRegister: 'dark_stylized_studio',
          palette: {
            background: '#010205',
            primary: '#46e6ff',
            secondary: '#f5b94a',
            accents: { highlight: '#ffd98a' },
          },
          typography: { displayFont: 'Outfit', bodyFont: 'Inter' },
          voiceAndAudio: {
            provider: 'elevenlabs',
            voiceName: 'George',
            voiceId: 'JBFqnCBsd6RMkjVDRZzb',
          },
          assetFiles: ['assets/palette.py'],
          referenceFiles: ['shots/ov_title/index.html', 'PLAN.md'],
          previewImagePath: 'assets/poster.png',
        },
      }),
    );
    assert.equal(saveRes.ok, true, JSON.stringify(saveRes));
    assert.equal(saveRes.filesSaved, 3);
    assert.equal(saveRes.hasPreview, true);

    // 4. template_list + template_get (with inline PNG preview + bundled files)
    const listRes = parseJsonText(await client.callTool({ name: 'template_list', arguments: {} }));
    assert.equal(listRes.ok, true);
    const listed = listRes.templates.find((t: any) => t.slug === TPL_SLUG);
    assert(listed, 'Saved template must appear in template_list');
    assert.equal(listed.assetCount, 1);
    assert.equal(listed.referenceCount, 2);
    assert.equal(listed.hasPreview, true);

    const getRaw: any = await client.callTool({
      name: 'template_get',
      arguments: { templateSlug: TPL_SLUG, includeFiles: true },
    });
    const getJson = parseJsonText(getRaw);
    assert.equal(getJson.ok, true);
    assert.equal(getJson.template.palette.primary, '#46e6ff');
    assert.equal(getJson.bundledFiles.length, 3);
    assert(getJson.bundledFiles.some((f: any) => f.projectPath === 'assets/palette.py' && f.content.includes('#46e6ff')));
    const previewImg = (getRaw.content || []).find((c: any) => c.type === 'image' && c.mimeType === 'image/png');
    assert(previewImg, 'template_get must attach inline PNG preview image block');

    // 4b. Overwrite replaces the whole template (old bundled files gone) and leaves no staging folders behind
    const overwriteRes = parseJsonText(
      await client.callTool({
        name: 'template_save',
        arguments: {
          templateSlug: TPL_SLUG,
          name: 'Vertical Explainer Theme',
          description: 'Reusable vertical science explainer theme',
          sourceProjectSlug: SRC_SLUG,
          overwrite: true,
          palette: { background: '#010205', primary: '#46e6ff', secondary: '#f5b94a' },
          assetFiles: ['assets/palette.py'],
          previewImagePath: 'assets/poster.png',
        },
      }),
    );
    assert.equal(overwriteRes.ok, true);
    assert.equal(overwriteRes.filesSaved, 1);
    assert.equal(fs.existsSync(path.join(TPL_DIR, 'reference')), false, 'overwrite must drop files from the old version');
    assert.equal(fs.existsSync(path.join(TPL_DIR, 'assets', 'palette.py')), true);
    const leftovers = fs.readdirSync(path.join(REPO_ROOT, 'templates')).filter((n) => n.startsWith(`.${TPL_SLUG}.`));
    assert.deepEqual(leftovers, [], 'template_save must clean up its staging/backup folders');

    // 4c. A copied template folder answers to its folder name; one with a missing asset fails project_create up front
    fs.cpSync(TPL_DIR, TPL_COPY_DIR, { recursive: true });
    const copyList = parseJsonText(await client.callTool({ name: 'template_list', arguments: {} }));
    assert(copyList.templates.some((t: any) => t.slug === TPL_COPY_SLUG), 'Copied template must be listed under its folder name');
    const copyGet = parseJsonText(
      await client.callTool({ name: 'template_get', arguments: { templateSlug: TPL_COPY_SLUG, includeFiles: false } }),
    );
    assert.equal(copyGet.template.slug, TPL_COPY_SLUG);
    fs.rmSync(path.join(TPL_COPY_DIR, 'assets', 'palette.py'));
    const incompleteRes: any = await client.callTool({
      name: 'project_create',
      arguments: { slug: DEST_SLUG, title: 'Should fail', template: TPL_COPY_SLUG },
    });
    assert.equal(incompleteRes.isError, true, 'project_create must fail when a template asset is missing');
    assert(parseJsonText(incompleteRes).error.includes('incomplete'));
    assert.equal(fs.existsSync(DEST_DIR), false, 'failed project_create must not leave a project folder');
    parseJsonText(await client.callTool({ name: 'template_delete', arguments: { templateSlug: TPL_COPY_SLUG } }));

    // 5. project_create inheriting template
    const createDest = parseJsonText(
      await client.callTool({
        name: 'project_create',
        arguments: {
          slug: DEST_SLUG,
          title: 'Episode 2',
          template: TPL_SLUG,
        },
      }),
    );
    assert.equal(createDest.ok, true);
    assert.equal(createDest.project.aspect, '9:16');
    assert.equal(createDest.project.width, 1080);
    assert.equal(createDest.project.height, 1920);
    assert.equal(createDest.project.fps, 30);
    assert.equal(createDest.project.defaultEngine, 'CYCLES');
    assert.equal(createDest.project.template, TPL_SLUG);
    assert.deepEqual(createDest.appliedTemplate.copiedAssets, ['assets/palette.py']);
    assert.equal(fs.existsSync(path.join(DEST_DIR, 'assets', 'palette.py')), true);
    assert.equal(fs.existsSync(path.join(DEST_DIR, 'assets', '__init__.py')), true);
    assert.equal(fs.existsSync(path.join(DEST_DIR, 'shots', 'ov_title', 'index.html')), false);
    assert.equal(fs.existsSync(path.join(DEST_DIR, 'PLAN.md')), false);

    // 6. Enforce draft-first cut rule
    const blockedFinalRes: any = await client.callTool({
      name: 'cut',
      arguments: { slug: DEST_SLUG, mode: 'final', message: 'should be blocked' },
    });
    assert.equal(blockedFinalRes.isError, true, 'cut(mode="final") without prior draft must fail');
    const blockedJson = parseJsonText(blockedFinalRes);
    assert.equal(blockedJson.ok, false);
    assert(blockedJson.error.includes('Draft review required'), `Unexpected error: ${blockedJson.error}`);

    // 7. Enforce explicit resolution on deliver (missing resolution must fail validation)
    let deliverRejected = false;
    try {
      const deliverRes: any = await client.callTool({
        name: 'deliver',
        arguments: { slug: DEST_SLUG, cutHash: 'HEAD' },
      });
      if (deliverRes.isError) deliverRejected = true;
    } catch {
      deliverRejected = true;
    }
    assert.equal(deliverRejected, true, 'deliver without resolution must fail validation');

    // 7b. deliver refuses a commit that was never rendered as a draft cut
    const ungatedDeliver: any = await client.callTool({
      name: 'deliver',
      arguments: { slug: DEST_SLUG, cutHash: 'HEAD', resolution: '1080p' },
    });
    assert.equal(ungatedDeliver.isError, true, 'deliver from a non-cut commit must fail');
    assert(parseJsonText(ungatedDeliver).error.includes('Draft review required'));

    // 7c. A draft that predates later edits no longer satisfies the final gate (stand-in draft manifest, no render)
    const headHash = execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: DEST_DIR, encoding: 'utf8' }).trim();
    const cutDir = path.join(DEST_DIR, '.montage', 'cuts', headHash);
    fs.mkdirSync(cutDir, { recursive: true });
    fs.writeFileSync(path.join(cutDir, 'cut.mp4'), 'stub');
    fs.writeFileSync(path.join(cutDir, 'poster.png'), TINY_PNG);
    fs.writeFileSync(
      path.join(cutDir, 'manifest.json'),
      JSON.stringify({
        hash: headHash,
        branch: 'main',
        message: 'stub draft',
        mode: 'draft',
        timestamp: new Date().toISOString(),
        durationSec: 1,
        width: 540,
        height: 960,
        fps: 30,
        mp4Path: path.join(cutDir, 'cut.mp4'),
        posterPath: path.join(cutDir, 'poster.png'),
        filmstripPaths: [],
        cachedShots: [],
        renderedShots: [],
        stageTimingsMs: {},
      }),
    );
    fs.writeFileSync(path.join(DEST_DIR, 'shots', 's99_new.py'), '# edited after the draft\n');
    const staleFinalRes: any = await client.callTool({
      name: 'cut',
      arguments: { slug: DEST_SLUG, mode: 'final', message: 'should be blocked: stale draft' },
    });
    assert.equal(staleFinalRes.isError, true, 'cut(mode="final") must fail when the project changed since the draft');
    const staleError = parseJsonText(staleFinalRes).error;
    assert(staleError.includes('changed since the last draft cut'), `Unexpected error: ${staleError}`);
    assert(staleError.includes('shots/s99_new.py'), `Changed file should be named: ${staleError}`);

    // 8. template_delete cleanup
    const delRes = parseJsonText(
      await client.callTool({
        name: 'template_delete',
        arguments: { templateSlug: TPL_SLUG },
      }),
    );
    assert.equal(delRes.ok, true);
    assert.equal(fs.existsSync(TPL_DIR), false);

    console.log('verify-templates PASSED!');
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(SRC_DIR, { recursive: true, force: true });
    fs.rmSync(DEST_DIR, { recursive: true, force: true });
    fs.rmSync(TPL_DIR, { recursive: true, force: true });
    fs.rmSync(TPL_COPY_DIR, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
