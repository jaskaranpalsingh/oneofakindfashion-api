# ONE OF A KIND FASHION — API

Backend API for the ONE OF A KIND FASHION store. The storefront and admin panel are in the separate `oneofakindfashion-web` repository.

## Setup

1. Copy `.env.example` to `.env` and fill in the values.
2. Install dependencies:

```bash
npm install
```

3. Start the API:

```bash
npm run dev
```

The API runs at `http://localhost:4000`.

## Other commands

```bash
npm run build
npm run test
npm run seed
npm run create-admin
```

The shared types and validation used by the API are in `packages/shared`.
