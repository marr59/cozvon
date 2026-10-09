FROM node:20-alpine

RUN apk add --no-cache python3 make g++ linux-headers

WORKDIR /app

COPY package.json ./
COPY tsconfig.json tsconfig.build.json ./
COPY prisma ./prisma/
COPY src ./src/
COPY beats ./beats/
COPY docker-entrypoint.sh ./

RUN npm install --legacy-peer-deps
RUN npx prisma generate
RUN npm run build

EXPOSE 3001

ENTRYPOINT ["sh", "docker-entrypoint.sh"]
