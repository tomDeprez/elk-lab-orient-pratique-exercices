#!/bin/bash
# Tunnel SSH inverse : expose le port 5044 de ta machine sur le VPS
# Le VPS pourra envoyer vers localhost:5044 → Logstash local

export SSHPASS='jp723i?dXtpi;Vst0+kY'

sshpass -e autossh \
  -M 20000 \
  -N \
  -o "ServerAliveInterval=30" \
  -o "ServerAliveCountMax=3" \
  -o "StrictHostKeyChecking=no" \
  -R 5065:localhost:5044 \
  root@147.93.122.96
