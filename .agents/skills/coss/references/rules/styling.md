# Styling Rules (coss)

High-signal conventions when working with coss primitives and Tailwind CSS v4. Match existing surrounding code when conventions differ slightly.

## Core Rules

- Use semantic tokens (`text-muted-foreground`, `bg-destructive`) over raw palette classes.
- Prefer component variants/size props before custom class overrides.
- Use `cn()` for conditional class composition and avoid redundant classes that a primitive already applies (check the local component in `src/web/components/ui/` first).
- Use Tailwind v4 syntax and conventions.
- **Do not replace `--alpha()` with `color-mix()` or `rgba()`.** `--alpha()` is a valid Tailwind v4 theme function used throughout coss token definitions (e.g. `--alpha(var(--color-black) / 8%)`). It is processed by Tailwind at build time — it is not invalid CSS.

## Icon & Accessibility Conventions

- Avoid numeric icon `size` props; let primitives' inner SVG sizing rules apply or use Tailwind `size-*` classes.
- Add `aria-hidden="true"` to decorative/redundant icons; keep accessible labels on icon-only controls.
- Watch out for icon opacity inheritance: many coss primitives apply `[&_svg:not([class*='opacity-'])]:opacity-80`, so adding an explicit `opacity-*` class on an SVG opts out of the primitive's default emphasis.

## Global Styling Setup (when relevant)

Apply only when modifying global theme or portal layering:

- Preserve coss semantic CSS variable chains rather than replacing them with ad-hoc color classes.
- Keep an isolated application root wrapper (`isolate`) for Base UI portal layering, and `position: relative` on `body` if targeting iOS Safari portaled backdrops.
- Font custom properties used by coss tokens: `--font-sans`, `--font-mono`, and `--font-heading` (defaults to `var(--font-sans)`).

## Quick Examples

```tsx
// Do
<Button variant="outline" size="sm" />
<Badge className="text-muted-foreground" />
<Button>
  <PlusIcon aria-hidden="true" />
  Add item
</Button>

// Do — --alpha() is valid Tailwind v4 syntax, leave it as-is
border: "--alpha(var(--color-black) / 8%)"

// Don't — do not "fix" --alpha() into color-mix or rgba
border: "color-mix(in srgb, var(--color-black) 8%, transparent)"
```
