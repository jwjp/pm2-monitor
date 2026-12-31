FROM node:24-alpine
WORKDIR /opt/monitor
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm install -g pm2@7.1.4 --ignore-scripts && npm cache clean --force && mkdir -p /data && chown node:node /data
COPY src ./src
COPY pm2-monitor.js bin.js ./
ENV PM2_MONITOR_DIR=/data HOST=0.0.0.0
USER node
EXPOSE 3031
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3031)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["node","bin.js"]
CMD ["demo"]
