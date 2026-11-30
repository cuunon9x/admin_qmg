# QMG Admin API — Cloud Run image
# No code change needed: index.js already listens on $PORT (Cloud Run sets
# PORT=8080), uses only process.env, memory uploads, Postgres + Cloudinary.
FROM node:20-alpine

WORKDIR /app

# Install deps first (better layer caching)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy the rest of the server code
COPY . .

ENV NODE_ENV=production
EXPOSE 8080

CMD ["node", "index.js"]
