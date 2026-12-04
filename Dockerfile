FROM node:24-alpine
# pdftotext for menu-PDF onboarding
RUN apk add --no-cache poppler-utils
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
COPY fixtures ./fixtures
ENV PORT=8787 DATA_DIR=/data
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s CMD wget -qO- http://localhost:8787/healthz || exit 1
USER node
CMD ["node", "src/server.ts"]
