![npm](https://img.shields.io/npm/v/vite-plugin-svg-spritegen?style=flat)
![GitHub](https://img.shields.io/github/license/jayalfredprufrock/vite-plugin-svg-spritegen?style=flat)
![npm](https://img.shields.io/npm/dy/vite-plugin-svg-spritegen?style=flat)

# vite-plugin-svg-spritegen

## Installation

v2.x is Vite 8+ only. Use v1.x for Vite 5-7

```bash
npm install -D vite-plugin-svg-spritegen
```

## Usage

```typescript
// vite.config.js
import { svgSpritegen } from 'vite-plugin-svg-spritegen';

export default {
  plugins: [
    svgSpritegen({
      input: [
        {
          baseDir: 'src/assets/icons',
        },
        {
          baseDir: 'node_modules/lucide-static/icons',
          removeAttrs: ['class', 'stroke-width', 'stroke-linecap', 'stroke-linejoin'],
        },
      ],
      outputDir: 'src/assets/icons',
    }),
  ],
};
```

Relative paths (`baseDir`, `outputDir`) are resolved against Vite's `root`. The output directory is created if it doesn't exist.

### Using the sprite: `virtual:svg-sprite`

Any module compiled by the app's Vite — app code **or a shared source package the app compiles** — can import the
app's sprite URL and typed icon names:

```ts
import { href, iconNames, type IconName } from 'virtual:svg-sprite';
```

- `href: string` — the sprite URL. In dev it's served from `outputDir` and updates via HMR when you add or remove an
  svg; in build it's the hashed emitted asset (always a separate file, regardless of `assetsInlineLimit`).
- `iconNames: readonly IconName[]` — every icon name from the source SVGs, sorted (not affected by `stripUnused`).
  Rendering icons by looping over `iconNames` isn't a reference `stripUnused` can see; whitelist those icons or
  disable stripping.
- `IconName` — the union of this app's icon names.

Each app's plugin instance answers for that app, so two apps with different icon sets each get their own sprite and
names, and a shared package needs no provider or per-app glue.

#### Setup

1. Add the plugin (above).
2. Add the client types, either in `tsconfig.json`:

   ```json
   { "compilerOptions": { "types": ["vite-plugin-svg-spritegen/client"] } }
   ```

   or with `/// <reference types="vite-plugin-svg-spritegen/client" />` in a `.d.ts` file (e.g. next to `vite-env.d.ts`).
3. **Commit the generated `types.ts`** in `outputDir` and make sure it's included in the app's TS program (it is if
   `outputDir` is under `src/`). It isn't a module you import — it augments `virtual:svg-sprite`:

   ```ts
   export {};

   declare module 'virtual:svg-sprite' {
     interface SpriteRegister {
       name:
         | "a-arrow-down"
         | "a-arrow-up";
     }
   }
   ```

   It regenerates on every dev-server start, build, and (in dev) whenever an svg is added or removed. Its output is
   sorted and byte-stable, and it carries eslint/biome ignore headers so formatters don't fight it.

A library typechecked on its own (no app's `types.ts` in its program) sees `IconName = string`. That's intended:
the exact union applies when the library is typechecked as part of an app.

#### Example Icon Component

```tsx
import { href, type IconName } from 'virtual:svg-sprite';
import type { FC, SVGProps } from 'react';

export const Icon: FC<SVGProps<SVGSVGElement> & { icon: IconName }> = ({ icon, ...props }) => (
  <svg {...props}>
    <use href={`${href}#${icon}`} />
  </svg>
);
```

```jsx
<Icon icon="plus" />
```

#### Multiple sprites

One sprite per app covers most needs: `input` takes several sources, and a `prefix` per source keeps their names
apart (`brand-logo`, `ui-close`) in a single sheet. If you do need separate sheets, give each additional plugin
instance its own `id` and `outputDir`:

```ts
svgSpritegen({ outputDir: 'src/icons' }), // virtual:svg-sprite
svgSpritegen({ id: 'virtual:svg-sprite/flags', input: { baseDir: 'src/flags' }, outputDir: 'src/flags' }),
```

```ts
import { href as flagsHref, type IconName as Flag } from 'virtual:svg-sprite/flags';
```

A custom id's `types.ts` declares that module in full (it isn't a `SpriteRegister` augmentation), so it needs no
client types — just keep it committed and in the TS program. Two instances with the same id fail at startup.

#### Vitest

If your Vitest config includes the plugin (e.g. Vitest reuses your `vite.config`), `virtual:svg-sprite` resolves
exactly as in dev. If it doesn't, the import fails to resolve. Either add the plugin, or alias the id to a stub:

```ts
// vitest.config.ts
export default defineConfig({
  test: { alias: { 'virtual:svg-sprite': new URL('./test/svg-sprite-stub.ts', import.meta.url).pathname } },
});

// test/svg-sprite-stub.ts
export const href = '/sprite.svg';
export const iconNames = [] as const;
```

### Migrating from v2

v3 removes the direct `sprite.svg` / `types.ts` imports in favor of `virtual:svg-sprite`.

```diff
- import spriteHref from '~/assets/icons/sprite.svg';
- import type { IconName } from '~/assets/icons/types';
- import { iconNames } from '~/assets/icons/types';
+ import { href as spriteHref, iconNames, type IconName } from 'virtual:svg-sprite';
```

Then add `vite-plugin-svg-spritegen/client` to your types (see Setup). `types.ts` no longer exports anything at
runtime, so imports from it will break — keep the file committed, but stop importing it. `sprite.svg` is still written
to `outputDir` in dev (and git-ignored) but is no longer written during build; the built sprite is emitted only as an
asset.

### Generated Files

The plugin writes these to `outputDir`:

- `sprite.svg` — the dev spritesheet (build emits its own hashed asset). Added to a `.gitignore` inside `outputDir`
  (disable with `gitignore: false`).
- `types.ts` — the `SpriteRegister` augmentation described above. **Commit it.**

### Stripping Unused Icons

By default the plugin scans your source files during `build` and drops any icons that
aren't referenced, keeping the emitted `sprite.svg` small. Configure this via `stripUnused`:

```typescript
svgSpritegen({
  outputDir: 'src/assets/icons',
  stripUnused: {
    // Set false to include every source SVG in the sprite.
    enabled: true,
    // A RegExp (or string) with a named capture group `icon`. Every match is checked
    // against the real icon set, so unrelated strings are ignored automatically.
    matchPattern: /['"`](?<icon>[^'"`\r\n]+?)['"`]/g,
    // Which files to scan / skip (node_modules is always excluded). These are matched by
    // rolldown's native glob engine, which supports `*`, `**`, and `[...]` character classes
    // but NOT extglobs like `?(x)`, `@(a|b)`, `+(...)` — list each extension explicitly.
    srcInclude: [
      '**/*.js', '**/*.jsx', '**/*.ts', '**/*.tsx',
      '**/*.mjs', '**/*.cjs', '**/*.mts', '**/*.cts',
      '**/*.md', '**/*.mdx',
    ],
    srcExclude: [],
    // Icon ids to always keep, even if they aren't detected in source.
    whitelist: [],
    // Packages under node_modules to scan too (node_modules is skipped otherwise).
    packagesInclude: [],
  },
});
```

The default `matchPattern` treats **any quoted string** (`"star"`, `'star'`, or
`` `star` ``) as a possible icon reference. Because each candidate is validated against the
generated icon set before being kept, over-matching is harmless — this catches icon names
wherever they appear (component props, object/record values, ternaries, arrays) rather than
only `icon="..."` assignments. Provide your own `matchPattern` (with an `icon` named group)
to narrow this if needed, and use `whitelist` for icons chosen in ways static analysis can't
see (e.g. names built from runtime data).

#### Icons referenced from shared packages

Files under `node_modules` aren't scanned, so an icon referenced **only** by a package there (e.g. a source-only UI
package whose `CloseButton` renders `"close"`) would be stripped from the build. List such packages in
`stripUnused.packagesInclude`:

```typescript
svgSpritegen({ outputDir: 'src/icons', stripUnused: { packagesInclude: ['@panelpro/components'] } });
```

Only the listed packages' own files are scanned, not their dependencies (this handles both flat and pnpm `.pnpm` layouts).
Workspace packages that Vite resolves to their real path outside `node_modules` (the default for symlinked
workspaces) are scanned already.
A missing icon only shows up in a production build (dev serves the full sprite), where it renders blank.

