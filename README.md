# Image Optimizer

A local image fetch-and-compress app. The API binds to `127.0.0.1`; URL mode downloads images to this machine, and Local mode uploads selected files to the local server in small batches.

## Requirements

- Node.js version from `.nvmrc` (Node.js 24)
- npm

## Install

From the project root:

```sh
npm install
```

## Development

Start the API and Vite client together:

```sh
npm run dev
```

Open the client URL printed by Vite (normally `http://127.0.0.1:5173`).

## Production build

```sh
npm run build
```

## Start the server

Build first, then start the API:

```sh
npm run build
npm start
```

The API listens on `http://127.0.0.1:3001`. Serve the production client separately when using the production build.

## Troubleshooting

- **Sharp installation or native binary errors:** use a supported Node.js version from `.nvmrc`, remove `node_modules`, then run `npm install` again. On Linux, ensure the platform's required C++ runtime libraries are installed.
- **Port already in use:** stop the process using port `3001` (API) or `5173` (Vite), then rerun `npm run dev`. Vite may choose another available port and print it; use that URL.
- **The browser reports the server offline:** check that the server started successfully and that `http://127.0.0.1:3001/api/health` returns `{"ok":true}`.
