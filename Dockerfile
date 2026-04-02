FROM node:22-slim

RUN apt-get update && npx playwright install-deps chromium && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install && npx playwright install chromium

COPY index.js ./

EXPOSE 3001
CMD ["npm", "start"]
