import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { FSWatcher, watch as watchDirs } from 'chokidar';
import { normalizePath } from 'vite';
import { buildSvgMap } from './build-svg-map';
import { VIRTUAL_MODULE_ID, writeTypes } from './write-types';
import { writeGitignore } from './write-gitignore';
import { buildSpriteContent, writeSprite } from './write-sprite';
import type { FilterPattern, Plugin, ViteDevServer } from 'vite';
import type { InputConfigWithDefaults, PluginConfig, StripUnusedConfig, SvgMap } from './types';

// Matches the contents of any single-quoted, double-quoted, or backtick string literal.
// Because every match is validated against the actual icon set before being kept (see the
// `transform` handler), this intentionally over-matches: it catches icon names wherever they
// appear — component props, object/record values, ternaries, arrays — not just `icon="..."`.
// Strings that don't correspond to a real icon are harmlessly ignored.
const defaultMatchPattern = /['"`](?<icon>[^'"`\r\n]+?)['"`]/g;

const inputConfigDefaults = {
  pattern: '**/*.svg',
  baseDir: './',
  prefix: '',
  removeAttrs: [],
  svgoPlugins: [],
  getSymbolId: config =>
    config.prefix +
    config.matchPath
      .replace(/\.[^/.]+$/, '')
      .replaceAll('/', '-')
      .toLowerCase(),
} satisfies InputConfigWithDefaults;

const stripUnusedDefaults = {
  enabled: true,
  matchPattern: defaultMatchPattern,
  // NOTE: rolldown's native `transform.filter.id` glob engine does not support extglobs
  // (e.g. `?(x)`), so patterns like `**/*.[jt]s?(x)` or `**/*.md?(x)` silently match nothing.
  // List each extension explicitly instead.
  srcInclude: [
    '**/*.js',
    '**/*.jsx',
    '**/*.ts',
    '**/*.tsx',
    '**/*.mjs',
    '**/*.cjs',
    '**/*.mts',
    '**/*.cts',
    '**/*.md',
    '**/*.mdx',
  ],
  srcExclude: [],
  whitelist: [],
  packagesInclude: [],
} satisfies Required<StripUnusedConfig>;

const SPRITE_URL_PLACEHOLDER = '__SVG_SPRITEGEN_SPRITE_URL_PLACEHOLDER__';

const toFilterArray = (p: FilterPattern): (string | RegExp)[] =>
  [p].flat().filter((x): x is string | RegExp => x != null);

export function svgSpritegen(config: PluginConfig): Plugin {
  const inputConfigs = Array.isArray(config.input)
    ? config.input
    : [config.input ?? inputConfigDefaults];
  // Relative paths (input baseDirs, outputDir) are resolved against Vite's root once it's known.
  const resolveInputs = (root: string) =>
    inputConfigs.map(inputConfig => ({
      ...inputConfigDefaults,
      ...inputConfig,
      baseDir: path.resolve(root, inputConfig.baseDir ?? inputConfigDefaults.baseDir),
    }));
  let inputConfigsResolved = resolveInputs(process.cwd());

  const stripUnusedResolved: Required<StripUnusedConfig> = { ...stripUnusedDefaults };
  if (typeof config.stripUnused === 'object') {
    Object.assign(stripUnusedResolved, config.stripUnused);
  } else if (config.stripUnused === false) {
    stripUnusedResolved.enabled = false;
  }

  const spriteNameResolved = config.spriteFileName ?? 'sprite.svg';
  const resolveOutput = (root: string) => {
    const outputPath = path.resolve(root, config.outputDir);
    return {
      outputPath,
      typesFilePath: normalizePath(path.join(outputPath, config.typesFileName ?? 'types.ts')),
      spriteFilePath: normalizePath(path.join(outputPath, spriteNameResolved)),
      gitignoreFilePath: normalizePath(path.join(outputPath, '.gitignore')),
    };
  };
  let { outputPath, typesFilePath, spriteFilePath, gitignoreFilePath } = resolveOutput(
    process.cwd(),
  );

  const matchPatternRe = new RegExp(stripUnusedResolved.matchPattern, 'g');

  const idIncludes = toFilterArray(stripUnusedResolved.srcInclude);
  // node_modules is skipped by the native filter (no JS call per dependency file) unless some
  // packages opted in; then the check moves into the handler, which only lets those through.
  const scanPackages = stripUnusedResolved.packagesInclude;
  const idExcludes = [
    ...(scanPackages.length ? [] : ['**/node_modules/**']),
    ...toFilterArray(stripUnusedResolved.srcExclude),
  ];
  const isScannedId = (id: string) => {
    const normalized = normalizePath(id);
    const at = normalized.lastIndexOf('/node_modules/');
    if (at === -1) return true;
    // The part after the innermost node_modules is the package that owns the file; this also
    // covers pnpm's .pnpm/<name>@<version>/node_modules/<name>/ layout, and excludes the
    // listed package's own dependencies.
    const rest = normalized.slice(at + '/node_modules/'.length);
    return scanPackages.some(pkg => rest.startsWith(`${pkg}/`));
  };

  const moduleId = config.id ?? VIRTUAL_MODULE_ID;
  const resolvedModuleId = `\0${moduleId}`;
  const escapeRe = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  let watcher: FSWatcher | undefined;
  let allSvgs: SvgMap;
  let svgsReady: Promise<SvgMap> | undefined;
  let servedIconNames: string | undefined;
  const referencedSvgs: SvgMap = new Map();
  let isBuild = false;
  let viteBase = '/';
  let spriteRefId: string | undefined;
  let server: ViteDevServer | undefined;

  // After the icon set changes in dev, drop the cached virtual module in every environment so
  // the next request re-runs `load` (new iconNames), and push an HMR update to the client.
  const invalidateVirtualModule = () => {
    if (!server) return;
    for (const environment of Object.values(server.environments)) {
      const mod = environment.moduleGraph.getModuleById(resolvedModuleId);
      if (!mod) continue;
      environment.moduleGraph.invalidateModule(mod);
      void environment.reloadModule(mod);
    }
  };

  const scanSvgs = async () => {
    // outputDir may not exist yet (e.g. all icons come from node_modules, so the project has no
    // icon folder of its own).
    mkdirSync(outputPath, { recursive: true });
    allSvgs = await buildSvgMap(inputConfigsResolved, spriteFilePath);
    // In build the sprite is emitted as an asset in buildEnd; nothing on disk is needed.
    if (!isBuild) writeSprite(spriteFilePath, allSvgs);
    return allSvgs;
  };

  // Rescans the icons. The promise is kept so `load` can wait for a scan that is already running.
  const refreshSvgs = () => {
    const scan = scanSvgs();
    svgsReady = scan;
    scan.catch(() => {
      // Let the next load retry rather than replaying the failure.
      if (svgsReady === scan) svgsReady = undefined;
    });
    return scan;
  };

  const serializeIconNames = (svgMap: SvgMap) => JSON.stringify([...svgMap.keys()].sort());

  const regenerate = async () => {
    await refreshSvgs();
    await writeTypes(typesFilePath, allSvgs, moduleId);
    invalidateVirtualModule();
  };

  return {
    name: 'svg-spritegen',
    api: { moduleId },
    enforce: 'pre',

    configResolved(viteConfig) {
      const sameId = viteConfig.plugins.filter(
        p => p.name === 'svg-spritegen' && (p.api as { moduleId?: string })?.moduleId === moduleId,
      );
      if (sameId.length > 1) {
        throw new Error(
          `[svg-spritegen] ${sameId.length} plugin instances use the module id "${moduleId}". ` +
            'Give each sprite its own `id` option.',
        );
      }

      isBuild = viteConfig.command === 'build';
      viteBase = viteConfig.base ?? '/';
      inputConfigsResolved = resolveInputs(viteConfig.root);
      ({ outputPath, typesFilePath, spriteFilePath, gitignoreFilePath } = resolveOutput(
        viteConfig.root,
      ));
    },

    configureServer(devServer) {
      server = devServer;
      devServer.httpServer?.once('close', () => void watcher?.close());
    },

    async buildStart() {
      await refreshSvgs();
      await writeTypes(typesFilePath, allSvgs, moduleId);

      if (config.gitignore !== false) {
        await writeGitignore(gitignoreFilePath, spriteNameResolved);
      }

      if (isBuild) return;

      // The module may have been loaded before buildStart (see `load`), with icons that have
      // since changed.
      if (servedIconNames !== undefined && servedIconNames !== serializeIconNames(allSvgs)) {
        invalidateVirtualModule();
      }

      const onWatch = (changedPath: string) => {
        if (normalizePath(changedPath) === spriteFilePath) return;
        if (!changedPath.endsWith('.svg')) return;
        regenerate().catch(e => console.error('[svg-spritegen] failed to regenerate sprite', e));
      };

      if (watcher) return; // buildStart can run more than once (e.g. dev server restarts)
      const inputPaths = inputConfigsResolved.map(c => c.baseDir);
      watcher = watchDirs(inputPaths, { ignoreInitial: true })
        .on('add', onWatch)
        .on('change', onWatch)
        .on('unlink', onWatch);
    },

    resolveId: {
      filter: { id: new RegExp(`^${escapeRe(moduleId)}$`) },
      handler() {
        return resolvedModuleId;
      },
    },

    load: {
      filter: { id: new RegExp(`^\\0${escapeRe(moduleId)}$`) },
      async handler() {
        // Vite's dev server only runs buildStart once it listens, but the module can be loaded
        // before that (e.g. by Astro's content.config.ts), so scan here if nothing has yet.
        servedIconNames = serializeIconNames(await (svgsReady ?? refreshSvgs()));
        const iconNames = `export const iconNames = Object.freeze(${servedIconNames});`;

        // Build: a placeholder swapped for the emitted asset's hashed URL in renderChunk. The
        // sprite is always emitted as a separate file, regardless of assetsInlineLimit.
        if (isBuild) {
          return `export const href = ${JSON.stringify(SPRITE_URL_PLACEHOLDER)};\n${iconNames}\n`;
        }

        // Dev (and Vitest): let Vite serve the sprite on disk as a URL asset, so it gets the
        // usual dev URL and file-change handling.
        return [
          `import href from ${JSON.stringify(`${spriteFilePath}?no-inline`)};`,
          'export { href };',
          iconNames,
          '',
        ].join('\n');
      },
    },

    transform: {
      filter: {
        id: { include: idIncludes, exclude: idExcludes },
        code: matchPatternRe,
      },
      handler(code, id) {
        if (!isBuild || !stripUnusedResolved.enabled) return null;
        if (!isScannedId(id)) return null;

        const matches = [...code.matchAll(matchPatternRe)].flatMap(
          ({ groups }) => groups?.icon ?? [],
        );

        for (const match of matches) {
          if (referencedSvgs.has(match)) continue;
          const svg = allSvgs.get(match);
          if (svg) referencedSvgs.set(match, svg);
        }

        return null;
      },
    },

    buildEnd() {
      if (!isBuild) return;

      for (const id of stripUnusedResolved.whitelist) {
        if (referencedSvgs.has(id)) continue;
        const svg = allSvgs.get(id);
        if (svg) referencedSvgs.set(id, svg);
      }

      const sourceMap = stripUnusedResolved.enabled ? referencedSvgs : allSvgs;

      spriteRefId = this.emitFile({
        type: 'asset',
        name: spriteNameResolved,
        source: buildSpriteContent(sourceMap),
      });
    },

    renderChunk: {
      filter: { code: SPRITE_URL_PLACEHOLDER },
      handler(code) {
        if (!spriteRefId) return null;

        const fileName = this.getFileName(spriteRefId);
        const baseSlash = viteBase.endsWith('/') ? viteBase : `${viteBase}/`;
        const url = `${baseSlash}${fileName}`;

        return code.replaceAll(SPRITE_URL_PLACEHOLDER, url);
      },
    },

    async closeBundle() {
      await watcher?.close();
    },
  };
}

export default svgSpritegen;
