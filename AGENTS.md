## Design System
Always read `DESIGN.md` before making any visual or UI decisions.
All font choices, colors, spacing, and aesthetic direction are defined there.
Do not deviate without explicit user approval.
In QA mode, flag any code that doesn't match `DESIGN.md`.

## Workbench confirmations
For new confirm/cancel prompts, reuse the existing dashboard Modal from representative-knowledge-rules.tsx and the shared d-modal styles. Keep cancel side-effect free and disable duplicate submission while a confirmation is pending.
