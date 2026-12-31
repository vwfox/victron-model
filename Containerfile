# The Victron runtime as an image (ghcr.io/vwfox/victron-bridge), built by build-image.sh for
# amd64 and arm64. @emfts/core comes from npm: 0.3.0-next.6 is what ../EMFTs/emfts holds; mqtt
# is the package the runtime used from the Zigbee2MQTT image before (MQTT_LIB).
FROM docker.io/library/node:22-bookworm-slim
WORKDIR /app
RUN npm init -y >/dev/null && npm install --omit=dev --no-audit --no-fund --no-package-lock @emfts/core@0.3.0-next.6 mqtt@5 \
    && npm cache clean --force
COPY model ./model
COPY src ./src
ENV NODE_ENV=production MQTT_LIB=/app/node_modules/mqtt HTTP_PORT=8092
USER node
EXPOSE 8092
CMD ["node", "--experimental-strip-types", "--no-warnings", "src/runtime/main.ts"]
