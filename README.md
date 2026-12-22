# Webhook Rescue

Receives webhooks, stores them, and delivers them to a destination. When the destination goes down, delivery pauses and resumes by itself once the destination is healthy again.

This is a learning project, built step by step. Current state: the recovery rules exist as pure functions, tested with simulated failures. Their state is stored in PostgreSQL and messages travel through a Redis queue. A demo shop can receive signed orders and fail on request. The webhook receiver and the worker are not there yet, so nothing is delivered.

## Development

Requires Node.js 26, pnpm 12 and Docker.

```sh
pnpm install
pnpm check
```

`pnpm check` runs formatting, lint, type checks, unit tests and a secret scan. It does not need Docker.

```sh
pnpm services
pnpm test:integration
```

`pnpm services` starts PostgreSQL on port 5433 and Redis on port 6380. The integration tests create temporary databases and queues there and remove them afterwards.

## Design documents (in Ukrainian)

- [States and transitions](docs/STATES.md)
- [Interfaces](docs/INTERFACES.md)
- [Data](docs/DATABASE.md)
- [Settings](docs/SETTINGS.md)
- [Demo shop](docs/SHOP.md)
- [Decisions](docs/DECISIONS.md)
