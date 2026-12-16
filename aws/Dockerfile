FROM public.ecr.aws/lambda/nodejs:24-arm64

COPY . ${LAMBDA_TASK_ROOT}/

ENV FAQ_ASSETS_DIR=/var/task/dist

CMD ["aws/handler.streamingHandler"]
