// Ambient types for the `virtual:svg-sprite` module provided by vite-plugin-svg-spritegen.
// Add to `compilerOptions.types` ("vite-plugin-svg-spritegen/client") or reference with
// `/// <reference types="vite-plugin-svg-spritegen/client" />`.

declare module 'virtual:svg-sprite' {
  /**
   * Augmented by the generated types file in the app's `outputDir`. Empty means the icon names
   * aren't known in this TS program (e.g. a library typechecked on its own), and `IconName`
   * falls back to `string`.
   */
  export interface SpriteRegister {}

  /** Union of the importing app's icon names, or `string` when no app has registered them. */
  export type IconName = SpriteRegister extends { name: infer N extends string } ? N : string;

  /** URL of the app's sprite sheet, for `<use href={`${href}#${name}`} />`. */
  export const href: string;

  /** Every icon name in the app's source SVGs, sorted. */
  export const iconNames: readonly IconName[];
}
