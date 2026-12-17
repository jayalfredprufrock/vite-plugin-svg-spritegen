import { FilterPattern } from 'vite';
import { Config as SvgoConfig } from 'svgo';
import { PresetDefaultOverrides } from 'svgo/plugins/plugins-types';

export interface InputConfig {
  pattern?: string;
  baseDir?: string;
  prefix?: string;
  getSymbolId?: (config: Omit<ResolvedInputConfig, 'symbolId'>) => string;
  removeAttrs?: string[];
  svgoPlugins?: SvgoConfig['plugins'];
  svgoOverrides?: PresetDefaultOverrides;
  svgo?: SvgoConfig | false;
}

export type InputConfigWithDefaults = Required<Omit<InputConfig, 'svgoOverrides' | 'svgo'>> &
  Pick<InputConfig, 'svgoOverrides' | 'svgo'>;

export interface ResolvedInputConfig extends InputConfigWithDefaults {
  symbolId: string;
  matchPath: string;
  filePath: string;
  content: string;
}

export type SvgMap = Map<string, ResolvedInputConfig>;

export interface StripUnusedConfig {
  enabled?: boolean;
  matchPattern?: string | RegExp;
  srcInclude?: FilterPattern;
  srcExclude?: FilterPattern;
  whitelist?: string[];
  /**
   * Package names whose files under node_modules are scanned for icon references too (e.g. a
   * source-only UI package that renders this app's icons). node_modules is otherwise skipped.
   */
  packagesInclude?: string[];
}

export interface PluginConfig {
  outputDir: string;
  input?: InputConfig | InputConfig[];
  stripUnused?: boolean | StripUnusedConfig;
  typesFileName?: string;
  spriteFileName?: string;
  gitignore?: boolean;
  /**
   * Module id this sprite is imported from. Defaults to 'virtual:svg-sprite', which is typed via
   * vite-plugin-svg-spritegen/client. Give additional sprites in the same app their own id; the
   * generated types file then declares that module in full.
   */
  id?: string;
}
