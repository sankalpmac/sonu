FROM node:22-slim
WORKDIR /app
COPY package.json ./
COPY *.js ./
COPY public ./public
ENV NODE_ENV=production PORT=3000 DB_FILE=/data/bookings.db TRUST_PROXY=1
RUN mkdir -p /data && chown -R node:node /data /app
USER node
EXPOSE 3000
CMD ["node", "--no-warnings", "server.js"]
