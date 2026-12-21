FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY *.mjs ./
ENV PORT=5000 NODE_ENV=production
EXPOSE 5000
CMD ["node", "server.mjs"]
