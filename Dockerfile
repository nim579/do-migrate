FROM node:iron-alpine AS build

WORKDIR /migrator

ADD ./package.json .
ADD ./package-lock.json .

RUN npm ci

COPY . .

RUN npm run build && rm -rf src

FROM node:iron-alpine AS app

WORKDIR /migrator

RUN apk add --no-cache postgresql16-client

ADD ./package.json .
ADD ./package-lock.json .

RUN npm ci --omit dev

COPY ./bin ./bin
COPY --from=build /migrator/lib ./lib

ENTRYPOINT ["npm", "start", "--"]
