# syntax=docker/dockerfile:1
FROM public.ecr.aws/lambda/nodejs:26-arm64@sha256:7198edb3b7dd894798e42a8b772b811b0d974b38d7cc13ef6e7ac702af1826c5 AS stage

WORKDIR /staging
COPY package.json ./package.json
COPY aws/handler.mjs aws/static-assets.mjs ./aws/
COPY worker.mjs semantic.mjs bedrock.mjs ./
COPY question-relevance/policy.mjs ./question-relevance/policy.mjs
COPY contact-routing/rank.mjs ./contact-routing/rank.mjs
COPY static/search.mjs static/related-search.mjs static/offline-data.mjs static/local-ai.mjs ./static/
COPY dist ./dist

RUN chmod -R a+rX,go-w,u-w /staging

FROM public.ecr.aws/lambda/nodejs:26-arm64@sha256:7198edb3b7dd894798e42a8b772b811b0d974b38d7cc13ef6e7ac702af1826c5

COPY --from=stage --chown=root:root /staging/ ${LAMBDA_TASK_ROOT}/

ENV FAQ_ASSETS_DIR=/var/task/dist
USER 10001:10001

CMD ["aws/handler.streamingHandler"]
