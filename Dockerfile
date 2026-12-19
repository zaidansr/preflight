# Worker image for Docker local testing OR registering as a Daytona Snapshot
# Build: docker build -t swarmqa-worker .
# Run locally against host server:
#   docker run --rm -e WS_URL=ws://host.docker.internal:3000/ws/worker \
#     -e TARGET_URL=http://host.docker.internal:3000/demo-app swarmqa-worker

FROM mcr.microsoft.com/playwright:v1.66.1-noble

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY worker.mjs ./

CMD ["node", "worker.mjs"]
