FROM --platform=$BUILDPLATFORM node:24-alpine3.24 AS build

WORKDIR /migrator

COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine3.24 AS app

WORKDIR /migrator

RUN apk add --no-cache postgresql16-client

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY ./bin ./bin
COPY --from=build /migrator/lib ./lib

ENTRYPOINT ["node", "bin/do-migrate.js"]
