# The Trivy version CI runs (.github/workflows/container.yml reads the FROM line below).
# Nothing builds this file. It exists so Dependabot's `docker` ecosystem can see the image and
# propose upgrades as PRs: Dependabot cannot update an image named inside a workflow `run:` step.
#
# Why the image and not aquasecurity/trivy-action: in March 2026 attackers force-pushed most
# trivy-action tags to a credential stealer and published a malicious Trivy release. A digest
# cannot be moved like a tag, and Dependabot's cooldown for this file (dependabot.yml) only
# proposes releases that have been public for a week, longer than those stayed up.
FROM aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36
