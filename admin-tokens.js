(() => {
  'use strict';
  const config = window.BIBLIOTECH_CONFIG || {};
  const status = document.querySelector('#admin-token-status');
  const generate = document.querySelector('#admin-token-generate');
  const validity = document.querySelector('#admin-token-validity');
  const output = document.querySelector('#admin-token-created');
  const list = document.querySelector('#admin-token-list');
  const requestList = document.querySelector('#admin-request-list');
  const requestStatus = document.querySelector('#admin-request-status');
  const requestRefresh = document.querySelector('#admin-request-refresh');
  if (!status || !window.supabase?.createClient || !config.supabaseUrl || !config.supabasePublishableKey) return;
  const client = window.supabase.createClient(config.supabaseUrl, config.supabasePublishableKey);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const fmt = value => value ? new Intl.DateTimeFormat('pt-BR',{dateStyle:'short',timeStyle:'short'}).format(new Date(value)) : '—';
  let selectedRequest = null;

  async function authorized() {
    const {data,error} = await client.auth.getUser();
    if (error || !data?.user) throw new Error('Entre com uma conta administradora.');
    const {data: profile,error: pError} = await client.from('usuarios').select('perfil,status').eq('auth_user_id',data.user.id).maybeSingle();
    if (pError) throw pError;
    if (!profile || profile.perfil !== 'Administrador' || profile.status !== 'Ativo') throw new Error('Somente administradores ativos podem gerenciar tokens.');
    const {data: principal,error: principalError} = await client.rpc('is_admin_principal');
    if (principalError) throw new Error('Execute a migração SQL de solicitações administrativas antes de gerenciar tokens.');
    if (principal !== true) throw new Error('Somente o administrador principal pode aprovar solicitações e gerar tokens.');
  }

  async function loadRequests() {
    try {
      await authorized();
      const {data,error} = await client.rpc('listar_solicitacoes_administrador');
      if (error) throw error;
      const rows = data || [];
      requestList.innerHTML = rows.map(row => {
        const pending = row.status === 'Pendente';
        const approved = row.status === 'Aprovada';
        const requestId = esc(row.id);
        const actions = pending
          ? `<button type="button" data-approve="${requestId}">Aprovar</button> <button type="button" data-reject="${requestId}">Recusar</button>`
          : approved
            ? `<button type="button" data-generate-for="${requestId}">Selecionar para token</button>`
            : row.status === 'Token Gerado'
              ? 'Aguardando utilização do token'
              : row.status === 'Concluida'
                ? 'Acesso concluído'
                : '—';
        return `<tr><td><strong>${esc(row.nome)}</strong></td><td>${esc(row.email)}</td><td>${fmt(row.solicitado_em)}</td><td>${esc(row.status)}</td><td>${actions}</td></tr>`;
      }).join('') || '<tr><td colspan="5">Nenhuma solicitação recebida.</td></tr>';
      requestStatus.textContent = `${rows.filter(r => r.status === 'Pendente').length} solicitação(ões) aguardando análise.`;
    } catch(error) {
      requestStatus.textContent = error.message || 'Não foi possível carregar as solicitações.';
    }
  }

  async function loadTokens() {
    try {
      await authorized();
      const {data,error} = await client.rpc('listar_tokens_administrador');
      if (error) throw error;
      list.innerHTML = (data || []).map(row => {
        const state = row.revogado_em ? 'Revogado' : row.utilizado_em ? 'Utilizado' : new Date(row.expira_em) <= new Date() ? 'Expirado' : 'Ativo';
        return `<tr><td>${esc(row.criador_nome)}</td><td>${fmt(row.criado_em)}</td><td>${fmt(row.expira_em)}</td><td>${state}</td><td>${!row.revogado_em && !row.utilizado_em && state === 'Ativo' ? `<button type="button" data-revoke="${row.id}">Revogar</button>` : '—'}</td></tr>`;
      }).join('') || '<tr><td colspan="5">Nenhum token gerado.</td></tr>';
    } catch(error) { status.textContent = error.message; }
  }

  requestList?.addEventListener('click', async event => {
    const approve = event.target.closest('[data-approve]');
    const reject = event.target.closest('[data-reject]');
    const select = event.target.closest('[data-generate-for]');
    if (approve || reject) {
      const actionButton = approve || reject;
      actionButton.disabled = true;
      try {
        await authorized();
        const rpc = approve
          ? 'aprovar_solicitacao_administrador'
          : 'rejeitar_solicitacao_administrador';
        const { error } = await client.rpc(rpc, { p_solicitacao_id: actionButton.dataset[approve ? 'approve' : 'reject'] });
        if (error) throw error;
        status.textContent = approve ? 'Solicitação aprovada. Agora é possível gerar o token.' : 'Solicitação recusada.';
        await loadRequests();
      } catch (error) {
        status.textContent = error.message || 'Não foi possível atualizar a solicitação.';
        actionButton.disabled = false;
      }
      return;
    }
    if (!select) return;
    selectedRequest = select.dataset.generateFor;
    generate.disabled = false;
    status.textContent = 'Solicitação aprovada selecionada. Escolha a validade e clique em Gerar token.';
    generate.scrollIntoView({behavior:'smooth',block:'center'});
  });

  generate?.addEventListener('click', async () => {
    if (!selectedRequest) {
      status.textContent = 'Selecione primeiro uma solicitação pendente.';
      return;
    }
    generate.disabled = true; output.hidden = true;
    try {
      await authorized();
      const hours = Number(validity.value);
      const {data,error} = await client.rpc('gerar_token_administrador',{
        p_solicitacao_id: Number(selectedRequest),
        p_validade_horas: hours
      });
      if (error) throw error;
      // Exibe imediatamente o token retornado; se a atualização do status falhar,
      // não perdemos o único momento em que o código está disponível.
      output.textContent = `TOKEN: ${data}`;
      output.hidden = false;
      status.textContent = 'Token gerado para a solicitação aprovada. Copie e envie ao solicitante; ele só será exibido agora.';
      selectedRequest = null; generate.disabled = true;
      await Promise.all([loadRequests(),loadTokens()]);
    } catch(error) {
      status.textContent = error.message || 'Falha ao gerar token.';
      generate.disabled = false;
    }
  });

  list?.addEventListener('click', async event => {
    const button = event.target.closest('[data-revoke]');
    if (!button) return;
    button.disabled = true;
    try {
      const {error} = await client.rpc('revogar_token_administrador',{p_id:Number(button.dataset.revoke)});
      if (error) throw error;
      status.textContent = 'Token revogado.';
      await loadTokens();
    } catch(error) { status.textContent = error.message; button.disabled = false; }
  });

  requestRefresh?.addEventListener('click', async () => {
    requestRefresh.disabled = true;
    requestRefresh.textContent = 'Consultando…';
    await loadRequests();
    await loadTokens();
    requestRefresh.disabled = false;
    requestRefresh.textContent = 'Atualizar solicitações';
  });
  // Não consulta automaticamente na abertura: a tela permanece neutra até o administrador solicitar.
  status.textContent = 'Clique em “Atualizar solicitações” para consultar.';
})();