# Webhook Rescue

Receives webhooks, stores them, and delivers them to a destination. When the destination goes down, delivery pauses and resumes by itself once the destination is healthy again.

This is a learning project, built step by step. Current state: the recovery rules exist as pure functions, tested with simulated failures. There is no server, queue or database yet, so nothing is delivered.

## Development

Requires Node.js 26 and pnpm 12.

```sh
pnpm install
pnpm check
```

`pnpm check` runs formatting, lint, type checks, tests and a secret scan.

## Design documents (in Ukrainian)

- [States and transitions](docs/STATES.md)
- [Interfaces](docs/INTERFACES.md)
- [Data](docs/DATABASE.md)
- [Settings](docs/SETTINGS.md)
- [Decisions](docs/DECISIONS.md)
