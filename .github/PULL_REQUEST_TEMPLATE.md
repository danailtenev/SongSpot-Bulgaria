## Summary
<!-- Briefly describe what this PR changes and why. -->

## Type of Change
- [ ] Bug fix
- [ ] New feature / UX improvement
- [ ] Catalog update (`data/songs.json`)
- [ ] Documentation / tooling

## Checklist
- [ ] `npm run check` passes (syntax check on all JS/MJS files)
- [ ] `npm test` passes
- [ ] If `data/songs.json` changed: `npm run validate:catalog -- --strict` passes with 0 errors and 0 warnings
- [ ] If `public/` CSS/JS changed: bumped matching `?v=` cache-busting query strings and checked desktop + mobile in EN & BG
- [ ] If user-facing text changed: added both `en` and `bg` translations in `public/js/i18n.js`
