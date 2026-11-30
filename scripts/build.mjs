/**
 * Bundles the self-contained MCP stdio server (mcp/server.mjs) and single-file
 * MCP App HTML (mcp/app.html) using esbuild, so the installed plugin needs zero
 * runtime node_modules.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = dirname(__dirname);
const localEsbuild = join(root, 'node_modules', '@esbuild', 'linux-x64', 'bin', 'esbuild');
if (!process.env.ESBUILD_BINARY_PATH && existsSync(localEsbuild)) {
  process.env.ESBUILD_BINARY_PATH = localEsbuild;
}

const esbuild = await import('esbuild');

mkdirSync(join(root, 'mcp'), { recursive: true });

// 1. Bundle MCP stdio server (externalize node:* built-ins).
await esbuild.build({
  entryPoints: [join(root, 'src', 'mcp_server.mjs')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: join(root, 'mcp', 'server.mjs'),
  external: ['node:*'],
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  minify: false,
});

// 2. Bundle browser MCP App JS and inline with styles.css into mcp/app.html.
const appJsResult = await esbuild.build({
  entryPoints: [join(root, 'src', 'ui', 'mcp_app.js')],
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  write: false,
  minify: true,
});

const jsCode = appJsResult.outputFiles[0].text;
const cssCode = readFileSync(join(root, 'src', 'ui', 'styles.css'), 'utf-8');

const html = `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Cache Meter</title>
  <style>${cssCode}</style>
</head>
<body>
  <div id="app"></div>
  <script>${jsCode}</script>
</body>
</html>
`;

writeFileSync(join(root, 'mcp', 'app.html'), html, 'utf-8');
console.log('Built mcp/server.mjs and mcp/app.html');
