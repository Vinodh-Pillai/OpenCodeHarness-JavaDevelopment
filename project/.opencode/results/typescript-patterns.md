---
description: TypeScript patterns and best practices
---
# TypeScript Patterns

## Core Principles

- Leverage TypeScript types for safety
- Prefer interfaces over types when possible
- Use generics for reusable components
- Avoid `any` type - use `unknown` or proper types

## File Organization

- Group by feature: `users/`, `products/`
- Co-locate types with implementations
- Use barrel files (`index.ts`) for clean imports
- Consistent export strategy: named exports prefered

## Performance Patterns

- Use `const enum` for constants
- Leverage utility types (`Partial`, `Readonly`, etc.)
- Use mapped types for object transformations
- Consider `typescript-ignore`Comments" for complex type patterns

## Common Patterns

### State Management
```typescript
type GameState = {
  players: Player[];
  currentTurn: number;
  status: 'playing' | 'paused' | 'ended';
};
```

### API Response Types
```typescript
type ApiResponse<T> = {
  data?: T;
  error?: ApiError;
  meta: {
    timestamp: string;
    requestId: string;
  };
};
```

## Quality Gates

- Run `tsc --noEmit` for type checking
- Run `npm run lint` for code quality
- Run `npm test` before commits

## Quick Link

TypeScript-specific patterns.
Also see common rules: `../common/coding-style.md`
'