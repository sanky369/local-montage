import {registerProductionTools} from './tools/production.js';
import { McpServer } from '@modelcontextprotocol/server';
import { registerAudioTools } from './tools/audio.js';
import { registerInspectTools } from './tools/inspect.js';
import { registerNotesTools } from './tools/notes.js';
import { registerProjectTools } from './tools/project.js';
import { registerRenderTools } from './tools/render.js';
import { registerTemplateTools } from './tools/templates.js';
import { registerVersionTools } from './tools/version.js';

export function createMontageMcpServer(): McpServer {
  const server = new McpServer(
    {
      name: 'local-montage',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  registerProductionTools(server);
  registerProjectTools(server);
  registerTemplateTools(server);
  registerInspectTools(server);
  registerRenderTools(server);
  registerNotesTools(server);
  registerVersionTools(server);
  registerAudioTools(server);

  return server;
}
