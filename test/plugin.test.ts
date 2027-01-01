import { realpathSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { build, createServer, type Rollup, type ViteDevServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { svgSpritegen } from '../src';
import { buildTypesContent } from '../src/write-types';

const svg = (d: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${d}"/></svg>`;

const tmpDirs: string[] = [];
const servers: ViteDevServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => s.close()));
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const makeApp = (icons: string[]) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'spritegen-')));
  tmpDirs.push(root);
  mkdirSync(path.join(root, 'src/icons'), { recursive: true });
  for (const name of icons)
    writeFileSync(path.join(root, 'src/icons', `${name}.svg`), svg('M0 0h24v24H0z'));
  writeFileSync(
    path.join(root, 'src/main.ts'),
    "import { href, iconNames } from 'virtual:svg-sprite';\nexport default { href, iconNames };\n",
  );
  return root;
};

const plugin = () => svgSpritegen({ input: { baseDir: 'src/icons' }, outputDir: 'src/icons' });

const startDev = async (root: string) => {
  const server = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    server: { middlewareMode: true, ws: false },
    plugins: [plugin()],
  });
  servers.push(server);
  await server.environments.ssr.pluginContainer.buildStart();
  return server;
};

const waitFor = async (check: () => Promise<boolean>, timeout = 5000) => {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeout) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 50));
  }
};

describe('generated types file', () => {
  it('augments virtual:svg-sprite with a sorted name union', () => {
    const content = buildTypesContent(['b-icon', 'a-icon']);
    expect(content).toContain("declare module 'virtual:svg-sprite' {");
    expect(content).toContain(
      '\tinterface SpriteRegister {\n\t\tname:\n\t\t| "a-icon"\n\t\t| "b-icon";\n\t}',
    );
    expect(content).toContain('/* eslint-disable */');
    expect(content).toMatch(/^export \{\};$/m);
  });

  it('is byte-stable regardless of input order', () => {
    expect(buildTypesContent(['z', 'a', 'm', 'A'])).toBe(buildTypesContent(['A', 'm', 'z', 'a']));
  });

  it('registers never when there are no icons', () => {
    expect(buildTypesContent([])).toContain('\t\tname:\n\t\t| never;');
  });
});

describe('virtual:svg-sprite in dev', () => {
  it('resolves and loads href + iconNames, and writes the types file', async () => {
    const root = makeApp(['star', 'plus']);
    const server = await startDev(root);

    const resolved = await server.environments.ssr.pluginContainer.resolveId('virtual:svg-sprite');
    expect(resolved?.id).toBe('\0virtual:svg-sprite');

    const mod = await server.ssrLoadModule('virtual:svg-sprite');
    expect(mod.href).toMatch(/^\/src\/icons\/sprite\.svg(\?|$)/);
    expect(mod.iconNames).toEqual(['plus', 'star']);
    expect(Object.isFrozen(mod.iconNames)).toBe(true);

    const types = readFileSync(path.join(root, 'src/icons/types.ts'), 'utf8');
    expect(types).toBe(buildTypesContent(['plus', 'star']));
  });

  it('invalidates the virtual module and rewrites types when an svg is added', async () => {
    const root = makeApp(['star']);
    const server = await startDev(root);
    expect((await server.ssrLoadModule('virtual:svg-sprite')).iconNames).toEqual(['star']);

    writeFileSync(path.join(root, 'src/icons/heart.svg'), svg('M1 1h2v2H1z'));
    await waitFor(async () => {
      const { iconNames } = await server.ssrLoadModule('virtual:svg-sprite');
      return iconNames.includes('heart');
    });
    expect(readFileSync(path.join(root, 'src/icons/sprite.svg'), 'utf8')).toContain('id="heart"');
    expect(readFileSync(path.join(root, 'src/icons/types.ts'), 'utf8')).toContain('"heart"');
  });

  describe('before the server listens (buildStart has not run)', () => {
    const startUnlistened = async (root: string) => {
      const server = await createServer({
        root,
        configFile: false,
        logLevel: 'silent',
        server: { port: 0, host: '127.0.0.1' },
        plugins: [plugin()],
      });
      servers.push(server);
      return server;
    };

    it.each([
      ['no sprite on disk', false],
      ['a sprite from an earlier run', true],
    ])('loads every icon with %s', async (_, hasSprite) => {
      const root = makeApp(['star', 'plus']);
      const spritePath = path.join(root, 'src/icons/sprite.svg');
      if (hasSprite) writeFileSync(spritePath, '<svg></svg>');
      const server = await startUnlistened(root);

      const mod = await server.ssrLoadModule('virtual:svg-sprite');
      expect(mod.iconNames).toEqual(['plus', 'star']);
      expect(mod.href).toMatch(/^\/src\/icons\/sprite\.svg(\?|$)/);
      expect(readFileSync(spritePath, 'utf8')).toContain('id="star"');
    });

    it('picks up icons added between the early load and buildStart', async () => {
      const root = makeApp(['star']);
      const server = await startUnlistened(root);
      expect((await server.ssrLoadModule('virtual:svg-sprite')).iconNames).toEqual(['star']);

      writeFileSync(path.join(root, 'src/icons/heart.svg'), svg('M1 1h2v2H1z'));
      await server.listen();
      expect((await server.ssrLoadModule('virtual:svg-sprite')).iconNames).toEqual([
        'heart',
        'star',
      ]);
    });
  });

  it('keeps two apps with different icon sets separate', async () => {
    const [a, b] = await Promise.all([startDev(makeApp(['alpha'])), startDev(makeApp(['beta']))]);
    expect((await a.ssrLoadModule('virtual:svg-sprite')).iconNames).toEqual(['alpha']);
    expect((await b.ssrLoadModule('virtual:svg-sprite')).iconNames).toEqual(['beta']);
  });
});

describe('virtual:svg-sprite in build', () => {
  it('points href at the hashed, emitted sprite even with a large assetsInlineLimit', async () => {
    const root = makeApp(['star', 'plus']);
    writeFileSync(
      path.join(root, 'src/main.ts'),
      "import { href, iconNames } from 'virtual:svg-sprite';\nexport default { href, iconNames, icon: 'star' };\n",
    );
    const output = (await build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [plugin()],
      build: {
        write: false,
        assetsInlineLimit: 1e9,
        rollupOptions: { input: 'src/main.ts', preserveEntrySignatures: 'strict' },
      },
    })) as Rollup.RollupOutput[];
    const files = [output].flat().flatMap(o => o.output);
    const sprite = files.find(
      f => f.type === 'asset' && f.fileName.endsWith('.svg'),
    ) as Rollup.OutputAsset;
    expect(sprite.fileName).toMatch(/^assets\/sprite-[\w-]+\.svg$/);
    expect(String(sprite.source)).toContain('id="star"');
    expect(String(sprite.source)).not.toContain('id="plus"'); // stripUnused still applies
    const chunk = files.find(f => f.type === 'chunk') as Rollup.OutputChunk;
    expect(chunk.code).toContain(`/${sprite.fileName}`);
    expect(chunk.code).not.toContain('PLACEHOLDER');
    expect(chunk.code).toMatch(/["'`]plus["'`]/); // iconNames is the full set
  });
});

const buildApp = async (
  root: string,
  pluginOptions: Partial<Parameters<typeof svgSpritegen>[0]> = {},
) => {
  const output = await build({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [
      svgSpritegen({ input: { baseDir: 'src/icons' }, outputDir: 'src/icons', ...pluginOptions }),
    ],
    build: {
      write: false,
      rollupOptions: { input: 'src/main.ts', preserveEntrySignatures: 'strict' },
    },
  });
  const files = [output as Rollup.RollupOutput].flat().flatMap(o => o.output);
  const sprite = files.find(
    f => f.type === 'asset' && f.fileName.endsWith('.svg'),
  ) as Rollup.OutputAsset;
  return String(sprite.source);
};

// A source-only package installed into node_modules (registry install or pnpm/npm copy, not a symlinked workspace).
const addUiPackage = (root: string) => {
  const pkgDir = path.join(root, 'node_modules/@acme/ui');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: '@acme/ui', type: 'module', main: 'index.ts' }),
  );
  writeFileSync(
    path.join(pkgDir, 'index.ts'),
    "import { href } from 'virtual:svg-sprite';\nexport const closeButton = { href, icon: 'close' };\n",
  );
  writeFileSync(
    path.join(root, 'src/main.ts'),
    "import { closeButton } from '@acme/ui';\nexport default { closeButton, icon: 'star' };\n",
  );
};

describe('stripUnused with icons referenced from node_modules packages', () => {
  it('drops icons only a node_modules package references, by default', async () => {
    const root = makeApp(['star', 'close', 'unused']);
    addUiPackage(root);
    const sprite = await buildApp(root);
    expect(sprite).toContain('id="star"');
    expect(sprite).not.toContain('id="close"');
  });

  it('keeps them when the package is listed in stripUnused.packagesInclude', async () => {
    const root = makeApp(['star', 'close', 'unused']);
    addUiPackage(root);
    const sprite = await buildApp(root, { stripUnused: { packagesInclude: ['@acme/ui'] } });
    expect(sprite).toContain('id="star"');
    expect(sprite).toContain('id="close"');
    expect(sprite).not.toContain('id="unused"');
  });
});

describe('multiple sprites via the id option', () => {
  const twoSprites = (root: string, secondId: string) => [
    svgSpritegen({ input: { baseDir: 'src/icons' }, outputDir: 'src/icons' }),
    svgSpritegen({ id: secondId, input: { baseDir: 'src/flags' }, outputDir: 'src/flags' }),
  ];

  it('serves each sprite under its own id', async () => {
    const root = makeApp(['star']);
    mkdirSync(path.join(root, 'src/flags'));
    writeFileSync(path.join(root, 'src/flags/fr.svg'), svg('M0 0h8v8H0z'));
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { middlewareMode: true, ws: false },
      plugins: twoSprites(root, 'virtual:svg-sprite/flags'),
    });
    servers.push(server);
    await server.environments.ssr.pluginContainer.buildStart();

    const icons = await server.ssrLoadModule('virtual:svg-sprite');
    const flags = await server.ssrLoadModule('virtual:svg-sprite/flags');
    expect(icons.iconNames).toEqual(['star']);
    expect(flags.iconNames).toEqual(['fr']);
    expect(flags.href).toMatch(/^\/src\/flags\/sprite\.svg/);
    expect(readFileSync(path.join(root, 'src/flags/types.ts'), 'utf8')).toBe(
      buildTypesContent(['fr'], 'virtual:svg-sprite/flags'),
    );
  });

  it('throws when two instances share an id', async () => {
    const root = makeApp(['star']);
    await expect(
      createServer({
        root,
        configFile: false,
        logLevel: 'silent',
        server: { middlewareMode: true, ws: false },
        plugins: twoSprites(root, 'virtual:svg-sprite'),
      }).then(s => (servers.push(s), s)),
    ).rejects.toThrow(/2 plugin instances use the module id "virtual:svg-sprite"/);
  });
});

describe('client types', () => {
  const typecheck = (files: Record<string, string>) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'spritegen-ts-'));
    tmpDirs.push(dir);
    const names = Object.entries(files).map(([name, content]) => {
      writeFileSync(path.join(dir, name), content);
      return path.join(dir, name);
    });
    const program = ts.createProgram([path.resolve(__dirname, '../client.d.ts'), ...names], {
      strict: true,
      noEmit: true,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      target: ts.ScriptTarget.ESNext,
      types: [],
    });
    return ts
      .getPreEmitDiagnostics(program)
      .map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  };

  const consumer = `
import { href, iconNames, type IconName } from 'virtual:svg-sprite';
export const ok: IconName = 'star';
export const url: string = href;
export const first: IconName | undefined = iconNames[0];
`;

  it('narrows IconName to the registered union', () => {
    expect(
      typecheck({ 'types.ts': buildTypesContent(['star', 'plus']), 'use.ts': consumer }),
    ).toEqual([]);
    const errors = typecheck({
      'types.ts': buildTypesContent(['star', 'plus']),
      'use.ts': `import type { IconName } from 'virtual:svg-sprite';\nexport const bad: IconName = 'nope';\n`,
    });
    expect(errors.join('\n')).toMatch(/"nope"/);
  });

  it('types a custom id alongside the default register', () => {
    const errors = typecheck({
      'types.ts': buildTypesContent(['star']),
      'flags.ts': buildTypesContent(['fr', 'de'], 'virtual:svg-sprite/flags'),
      'use.ts': `
import type { IconName } from 'virtual:svg-sprite';
import { href, type IconName as Flag } from 'virtual:svg-sprite/flags';
export const icon: IconName = 'star';
export const flag: Flag = 'fr';
export const url: string = href;
export const bad: Flag = 'star';
`,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/"star"/);
  });

  it('falls back to string without a registration', () => {
    expect(
      typecheck({
        'use.ts': `import type { IconName } from 'virtual:svg-sprite';\nexport const any: IconName = 'anything';\ntype Check = string extends IconName ? true : false;\nexport const c: Check = true;\n`,
      }),
    ).toEqual([]);
  });
});
