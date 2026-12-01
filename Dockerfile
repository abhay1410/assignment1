FROM node:24-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .
RUN mkdir -p /app/data && chown node:node /app/data

ENV HOST=0.0.0.0 \
    PORT=8000 \
    TASKS_DB_PATH=/app/data/tasks.sqlite

USER node
EXPOSE 8000
CMD ["npm", "start"]
