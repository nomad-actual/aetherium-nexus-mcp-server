FROM node:26-alpine3.25
ENV NODE_ENV=production

ARG VERSION=dev
ENV MCP_SERVER_VERSION=${VERSION}

WORKDIR /app

COPY package.json yarn.lock .yarnrc.yml ./

# Node 26 Alpine ships npm but no Corepack; install Corepack to get Yarn 4
# (the version pinned in package.json) for the production install.
RUN npm install --global corepack@0.37.0 \
    && corepack enable \
    && yarn workspaces focus --production \
    # Clean the apk cache to shave ~1 MiB
    && rm -rf /var/cache/apk/* \
    # Run as non-root — the app fetches untrusted content and runs jsdom
    && addgroup -S appgroup && adduser -S appuser -G appgroup

COPY . .

USER appuser

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "--experimental-strip-types", "src/app.ts"]
