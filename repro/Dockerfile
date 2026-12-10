# Throwaway input for the cache-upload reproduction: six layers of LAYER_MB random megabytes each.
# Random data does not compress, so each layer's uploaded blob is about LAYER_MB megabytes.
FROM alpine:3.20
ARG LAYER_MB=250
RUN head -c "$((LAYER_MB * 1000000))" /dev/urandom > /blob1
RUN head -c "$((LAYER_MB * 1000000))" /dev/urandom > /blob2
RUN head -c "$((LAYER_MB * 1000000))" /dev/urandom > /blob3
RUN head -c "$((LAYER_MB * 1000000))" /dev/urandom > /blob4
RUN head -c "$((LAYER_MB * 1000000))" /dev/urandom > /blob5
RUN head -c "$((LAYER_MB * 1000000))" /dev/urandom > /blob6
