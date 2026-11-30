# Etapa 13 — núcleo do worker da fila

## Implementado no repositório
- Módulo `apps/api/src/clip-worker.js` com reivindicação SQL atômica usando `FOR UPDATE SKIP LOCKED`.
- Lease com token individual, proprietário, expiração e heartbeat inicial.
- Função de heartbeat renovável que só estende o lease se o token ainda pertencer ao worker; retorna perda de propriedade sem alterar lease de outro processo.
- Registro da tentativa principal no mesmo comando SQL que reivindica o trabalho.
- Conclusão condicionada ao token ainda pertencer ao worker.
- Resultado positivo vai somente para `review_pending`; falhas ou motor não validado vão para `needs_attention`.
- Motor reserva não é acionado implicitamente.
- Testes unitários com banco simulado para fila vazia, motor indisponível e resultado positivo.

## Ainda pendente
- Ligar worker ao processo de execução/serviço.
- Integrar heartbeat recorrente durante execuções longas.
- Definir recuperação manual/segura de leases expirados sem reexecutar um processo que talvez ainda esteja ativo.
- Ligar Chopify ao caminho real e validar existência, tamanho e integridade dos arquivos gerados.
- Auditar e implementar adaptador PeakCut independente.
- Failover somente após comprovar que a tentativa anterior terminou.
- Testes reais com PostgreSQL e vídeos.

## Validação
Os testes automatizados de CI cobrem o núcleo SQL/lease com banco simulado. A renovação do heartbeat tem testes de propriedade do token. Ainda não há execução contínua de worker nem execução de vídeo real.
