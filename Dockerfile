FROM docker:cli AS docker-cli

FROM node:22-alpine

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /app
COPY server.mjs index.html ./

ENV NODE_ENV=production
EXPOSE 3000
USER node
CMD ["node", "server.mjs"]
