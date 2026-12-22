# Webhook Rescue

Receives webhooks, stores them, and delivers them to a destination. When the destination goes down, delivery pauses and resumes by itself once the destination is healthy again.

This is a learning project, built step by step. Current state: the recovery rules exist as pure functions, tested with simulated failures. Their state is stored in PostgreSQL and messages travel through a Redis queue. The receiver checks the signature of a webhook, stores it and queues it. The worker delivers it to a demo shop, retries failures, pauses when the shop keeps failing and resumes by itself: first one order as a probe, then growing portions. Messages that the queue lost are found in PostgreSQL and queued again. A person can list the messages that need attention, send them again, and stop or resume delivery.

## Run it

Requires Node.js 26, pnpm 12 and Docker.

```sh
pnpm install
pnpm app
pnpm demo
```

`pnpm app` creates a local key in `.env` and starts the receiver on port 3001, the shop on port 3002, the worker, PostgreSQL and Redis. `pnpm demo` sends a signed order, the same order again and a forged one, then checks that the shop has exactly one order. `pnpm demo:attention` lets the shop reject an order, repairs the shop and sends the order again. `pnpm demo:outage` takes the shop down, sends 20 orders, brings it back and waits until all of them arrive, which takes up to two minutes. `pnpm demo:crash` loses an answer of the shop, then kills the worker in the middle of a request, and checks that the shop still has exactly one order each time.

## Development

```sh
pnpm check
```

`pnpm check` runs formatting, lint, type checks, unit tests, a build and a secret scan. It does not need Docker.

```sh
pnpm services
pnpm test:integration
```

`pnpm services` starts PostgreSQL on port 5433 and Redis on port 6380. The integration tests create temporary databases and queues there and remove them afterwards.

## Design documents (in Ukrainian)

- [States and transitions](docs/STATES.md)
- [Interfaces](docs/INTERFACES.md)
- [Data](docs/DATABASE.md)
- [Failures and how they are tested](docs/FAILURES.md)
- [Settings](docs/SETTINGS.md)
- [Receiver](docs/RECEIVER.md)
- [Manual control](docs/CONTROL.md)
- [Worker](docs/WORKER.md)
- [Demo shop](docs/SHOP.md)
- [Decisions](docs/DECISIONS.md)
