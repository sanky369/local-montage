/**
 * Call one local-montage MCP tool from the command line (for agents without the MCP server attached).
 *
 *   npx tsx scripts/mcp-call.ts <tool> <args.json | -> [imageOutDir]
 *
 * Prints the JSON text block. Image blocks are written as PNG files into imageOutDir
 * (default: .montage-mcp-images/) and their paths printed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { REPO_ROOT } from '../packages/shared/src/env.js';

async function main() {
  const [tool, argsSrc, outDirArg] = process.argv.slice(2);
  if (!tool) {
    console.error('usage: mcp-call.ts <tool> <args.json|-> [imageOutDir]');
    process.exit(2);
  }
  let args: Record<string, unknown> = {};
  if (argsSrc === '-') args = JSON.parse(fs.readFileSync(0, 'utf8'));
  else if (argsSrc) args = JSON.parse(fs.readFileSync(argsSrc, 'utf8'));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(REPO_ROOT, 'packages', 'mcp-server', 'dist', 'index.js'), '--stdio'],
    cwd: REPO_ROOT,
    stderr: 'inherit',
  });
  const client = new Client({ name: 'mcp-call', version: '0.1.0' });
  await client.connect(transport);
  try {
    const res: any = await client.callTool({ name: tool, arguments: args }, { timeout: 6 * 60 * 60 * 1000, resetTimeoutOnProgress: true });
    const outDir = path.resolve(outDirArg || path.join(REPO_ROOT, '.montage-mcp-images'));
    let n = 0;
    for (const block of res.content || []) {
      if (block.type === 'text') console.log(block.text);
      else if (block.type === 'image') {
        fs.mkdirSync(outDir, { recursive: true });
        const ext = (block.mimeType || 'image/png').split('/')[1] || 'png';
        const p = path.join(outDir, `${tool}_${Date.now()}_${n++}.${ext}`);
        fs.writeFileSync(p, Buffer.from(block.data, 'base64'));
        console.log(`[image] ${p}`);
      }
    }
    if (res.isError) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
