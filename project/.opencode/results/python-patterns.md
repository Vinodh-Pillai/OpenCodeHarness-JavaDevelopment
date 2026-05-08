---
description: Python patterns and best practices
---

# Python Patterns

## Core Principles

- Follow PEP 8 style guide
- Use type hints for all functions
- Prefer composition over inheritance
- Use context managers for resource handling

## File Organization

- Group by feature: `users/`, `products/`
- Use `__init__.py` for module initialization
- Consistent naming: `snake_case` for modules/functions

## Performance Patterns

- Use list comprehensions for simple transformations
- Leverage `itertools` and `functools`
- Use generator functions for large datasets
- Profile before optimizing

## Common Patterns

### API Response Types
```python
from typing import Optional, List, Dict, Any

class ApiResponse:
    def __init__(
        self,
        data: Optional[Dict[str, Any]],
        error: Optional[str],
        meta: Dict[str, Any]
    ):
        self.data = data
        self.error = error
        self.meta = meta
```

### Context Manager
```python
class DatabaseConnection:
    def __enter__(self):
        self.connect()
        return self
    
    def __exit__(self, exc_type, exc_val, exc_tb):
        self.disconnect()
```

## Quality Gates

- Run `flake8` for style checking
- Run `mypy` for type checking
- Run tests with `pytest`

## Quick Link

Python-specific patterns.
Also see common rules: `../common/coding-style.md`
'