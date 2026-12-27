# Disposable, unprivileged, network-isolated static scanner image
FROM python:3.12-slim@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 65532 soirepo \
    && useradd -u 65532 -g 65532 -m -s /usr/sbin/nologin soirepo

# Install pinned static scanners (runtime enforces --no-llm, --network=none, read-only rootfs):
# - NVIDIA SkillSpector @ c41a67a6e4a1832d0af964e4880f3f930863f602 (Apache-2.0)
# - Cisco Skill Scanner prebuilt wheel from PyPI (Apache-2.0)
RUN pip install --no-cache-dir \
    "git+https://github.com/NVIDIA/SkillSpector.git@c41a67a6e4a1832d0af964e4880f3f930863f602" \
    "cisco-ai-skill-scanner==2.3.4"

USER 65532:65532
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/env"]
