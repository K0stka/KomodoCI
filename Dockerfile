FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production DB_PATH=/data/komodoci.sqlite
COPY package.json server.js store.js events.js github.js komodo.js repo-token.js ./
COPY public ./public
COPY assets ./assets
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
