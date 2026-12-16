FROM node:20-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*

ENV PDF_BROWSER_PATH=/usr/bin/chromium

WORKDIR /usr/src/app

COPY package*.json ./

RUN npm install --only=production

COPY . .

EXPOSE 10000

CMD [ "node", "telegram_advanced_bot.js" ]
