export const starter = `---
name: Harbour
colors:
  primary: "#145958"
  secondary: "#b45230"
  neutral: "#faf8f2"
  ink: "#172e34"
typography:
  h1:
    fontFamily: Georgia
    fontSize: 2rem
  body-md:
    fontFamily: Arial
    fontSize: 1rem
rounded:
  md: 8px
spacing:
  md: 16px
components:
  report:
    backgroundColor: "{colors.neutral}"
    textColor: "{colors.ink}"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "#ffffff"
---
## Overview
Use generous margins and a quiet editorial layout.

## Colors
Use deep teal for actions and terracotta for small accents.

## Typography
Pair serif headlines with plain sans-serif body text.

## Layout
Use a single column for reports and a responsive grid for cards.

## Elevation & Depth
Prefer fine borders to shadows.

## Shapes
Round controls gently and keep page edges square.

## Components
Use one primary action per section.

## Do's and Don'ts
Keep long text left aligned. Avoid decorative gradients.
`
export type Design = { source: string; decisions: string }
export type DesignRequest = {
  action: 'list' | 'read' | 'preview' | 'save' | 'assign' | 'bundle' | 'import' | 'export' | 'folder' | 'pdf'
  id?: string
  scope?: string
  design?: Design
  document?: string
}
export type DesignResult = {
  items?: { id: string; name: string }[]
  assignments?: Record<string, string>
  id?: string
  design?: Design
  preview?: {
    name: string
    colors: Record<string, string>
    fonts: Record<string, string>
    components: { key: string; background?: string; color?: string }[]
    issues: string[]
    html: string
  }
}
