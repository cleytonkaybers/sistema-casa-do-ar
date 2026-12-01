import React, { useState, useRef } from 'react';
import { useDebounce } from '@/hooks/useDebounce';
import { base44 } from '@/api/base44Client';
import { listAll } from '@/lib/utils/listAll';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Plus, Search, Loader2, Calendar, CheckCircle2, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import ServicoForm from '../components/servicos/ServicoForm';
import ServicoCard from '../components/servicos/ServicoCard';
import ReagendarModal from '../components/servicos/ReagendarModal';
import CompartilharModal from '../components/servicos/CompartilharModal';
import ConclusaoModal from '../components/servicos/ConclusaoModal';
import ConfirmDialog from '@/components/ConfirmDialog';
import { toast } from 'sonner';
import { format, parseISO, startOfWeek, endOfWeek, isWithinInterval, isAfter } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { usePermissions } from '@/components/auth/PermissionGuard';
import { isApenasTiposIgnorados } from '@/lib/utils/tipoServico';
import { matchClienteSearch, acharClientePorIdentidade } from '@/lib/utils/buscaCliente';
import { calcularComissao, percentualDoTecnico } from '@/lib/comissao';
import { provisionarTecnicosFinanceiro, filtrarTecnicosParaComissao, ehEquipeAdm, acharUsuarioDoTecnico } from '@/lib/utils/tecnicosFinanceiro';

export default function ServicosPage() {
  const { hasPermission, isAdmin, user: currentUser, loading: loadingUser } = usePermissions();
  const [showForm, setShowForm] = useState(false);
  const [editingServico, setEditingServico] = useState(null);
  const [searchTerm, setSearchTerm] = useState('');
  const debouncedSearch = useDebounce(searchTerm);
  const [equipeFilter, setEquipeFilter] = useState('todas');
  const [isDeleting, setIsDeleting] = useState(false);
  const [showReagendarModal, setShowReagendarModal] = useState(false);
  const [servicoParaReagendar, setServicoParaReagendar] = useState(null);
  const [showCompartilharModal, setShowCompartilharModal] = useState(false);
  const [servicoConcluido, setServicoConcluido] = useState(null);
  const [showConclusaoModal, setShowConclusaoModal] = useState(false);
  const [servicoParaConcluir, setServicoParaConcluir] = useState(null);
  // Estado dedicado de "conclusao em andamento" — cobre os 5 passos da conclusao
  // (Servico, Atendimento, Comissao, PagamentoCliente, Preventiva).
  // updateMutation.isPending so cobria o Passo 1, deixando 2-5 sem bloqueio.
  const [isConcluindo, setIsConcluindo] = useState(false);
  // Ref para detectar e bloquear re-entrada (double-click) sem depender de re-render.
  const isConcluindoRef = useRef(false);
  const [expandedDias, setExpandedDias] = useState({});
  const [servicoParaDeletar, setServicoParaDeletar] = useState(null);
  const [currentPageSemData, setCurrentPageSemData] = useState(1);
  // Por padrao mostra so a semana atual; toggle abre semanas futuras
  // (evita confusao do tecnico com servicos agendados pra proxima semana).
  const [verFuturos, setVerFuturos] = useState(false);
  // Painel ADM "Concluídos da semana" com exclusão TOTAL (cascata)
  const [verConcluidos, setVerConcluidos] = useState(false);
  // { servico, resumo (prévia da função), confirmado (checkbox), executando }
  const [exclusaoTotal, setExclusaoTotal] = useState(null);
  const SERVICOS_POR_DIA = 5;
  const SERVICOS_POR_PAGINA = 20;

  const queryClient = useQueryClient();

  const { data: servicos = [], isLoading } = useQuery({
    queryKey: ['servicos'],
    queryFn: () => listAll('Servico', '-created_date'),
  });

  const { data: equipes = [] } = useQuery({
    queryKey: ['equipes'],
    queryFn: () => listAll('Equipe'),
  });

  const { data: usuarios = [] } = useQuery({
    queryKey: ['usuarios'],
    queryFn: () => listAll('User'),
  });

  const createMutation = useMutation({
    mutationFn: async (data) => {
      const { sem_registro_cliente, ...servicoData } = data;
      const servico = await base44.entities.Servico.create(servicoData);

      // Trabalhos secundarios em BACKGROUND — nao bloqueia o "Salvo!".
      // O modal fecha imediatamente apos o create. Cliente automatico e
      // notificacoes aparecem em segundo plano via toast adicional.
      (async () => {
        // 1) Cadastro automatico de cliente (se nao for "sem_registro_cliente")
        if (!sem_registro_cliente) {
          try {
            const telefoneLimpo = data.telefone?.replace(/\D/g, '') || '';
            const nomeLower = data.cliente_nome?.trim().toLowerCase() || '';
            const [porTelefone, porNome] = await Promise.all([
              telefoneLimpo ? base44.entities.Cliente.filter({ telefone: data.telefone }) : Promise.resolve([]),
              listAll('Cliente'),
            ]);
            const jaExistePorTelefone = porTelefone.length > 0;
            const jaExistePorNome = porNome.some(c => c.nome?.trim().toLowerCase() === nomeLower);
            if (!jaExistePorTelefone && !jaExistePorNome) {
              await base44.entities.Cliente.create({
                nome: data.cliente_nome,
                telefone: data.telefone,
                endereco: data.endereco || '',
                latitude: data.latitude || null,
                longitude: data.longitude || null,
              });
              toast.success('Cliente cadastrado automaticamente!');
              queryClient.invalidateQueries({ queryKey: ['clientes'] });
            }
          } catch (err) {
            console.error('[Servicos] cadastro automatico cliente falhou:', err);
          }
        }

        // 2) Notificar membros da equipe (em paralelo)
        if (data.equipe_id) {
          try {
            const todosUsuarios = await listAll('User');
            const membrosDaEquipe = todosUsuarios.filter(u => u.equipe_id === data.equipe_id && u.email);
            await Promise.all(
              membrosDaEquipe.map(u =>
                base44.entities.Notificacao.create({
                  usuario_email: u.email,
                  tipo: 'atendimento_criado',
                  titulo: '🔧 Novo serviço atribuído',
                  mensagem: `${data.tipo_servico || 'Serviço'} para ${data.cliente_nome || 'cliente'}${data.data_programada ? ` em ${data.data_programada}` : ''}${data.horario ? ` às ${data.horario}` : ''}.`,
                  cliente_nome: data.cliente_nome || '',
                  atendimento_id: servico?.id || '',
                  lida: false,
                })
              )
            );
          } catch (err) {
            console.error('[Servicos] notificar equipe falhou:', err);
          }
        }
      })().catch(err => console.error('[Servicos] tarefa secundaria falhou:', err));

      return servico;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['servicos'] });
      queryClient.invalidateQueries({ queryKey: ['clientes'] });
      setShowForm(false);
      setEditingServico(null);
      toast.success('Serviço cadastrado com sucesso!');
    },
    onError: () => toast.error('Erro ao cadastrar serviço'),
  });

  const updateMutation = useMutation({
    mutationFn: async ({ id, data, servicoAnterior }) => {
      const result = await base44.entities.Servico.update(id, data);
      // Registrar no histórico de alterações
      try {
        const me = await base44.auth.me();
        const campos = Object.keys(data).filter(k => k !== 'usuario_atualizacao_status' && k !== 'data_atualizacao_status');
        if (campos.length > 0) {
          await base44.entities.LogAuditoria.create({
            usuario_email: me?.email || '',
            usuario_nome: me?.full_name || me?.email || '',
            acao: 'atualizar',
            entidade: 'Servico',
            entidade_id: id,
            dados_depois: JSON.stringify(data),
            observacao: campos.map(k => {
              const antes = servicoAnterior?.[k];
              const depois = data[k];
              return antes !== undefined && antes !== depois ? `${k}: "${antes}" → "${depois}"` : `${k}: "${depois}"`;
            }).join('; '),
            sucesso: true,
          });
        }
      } catch (_) {
        // Log failure must not block the update
      }
      return result;
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ['servicos'] });
      queryClient.invalidateQueries({ queryKey: ['log_auditoria_servico', variables.id] });
      if (!variables.silencioso) {
        setShowForm(false);
        setEditingServico(null);
        toast.success('Serviço atualizado!');
      }
    },
    onError: () => toast.error('Erro ao atualizar serviço'),
  });

  const deleteMutation = useMutation({
    mutationFn: (id) => base44.entities.Servico.delete(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['servicos'] });
      toast.success('Serviço excluído!');
    },
    onError: () => toast.error('Erro ao excluir serviço'),
  });

  const handleSave = async (data) => {
    try {
      if (editingServico) {
        await updateMutation.mutateAsync({ id: editingServico.id, data });
      } else {
        // Gerar número de OS automaticamente para novos serviços
        const maxOs = servicos
          .map(s => parseInt((s.os_numero || '').replace(/\D/g, '') || '0'))
          .reduce((max, n) => Math.max(max, n), 0);
        const os_numero = `OS-${String(maxOs + 1).padStart(4, '0')}`;
        await createMutation.mutateAsync({ ...data, os_numero });
      }
    } catch (error) {
      console.error('Erro ao salvar:', error);
      toast.error('Erro ao salvar serviço: ' + (error.message || 'Tente novamente'));
    }
  };

  const handleEdit = (servico) => {
    setEditingServico(servico);
    setShowForm(true);
  };

  const handleDelete = (servico) => {
    setServicoParaDeletar(servico);
  };

  const confirmarDelete = async () => {
    if (!servicoParaDeletar) return;
    setIsDeleting(true);
    try {
      await deleteMutation.mutateAsync(servicoParaDeletar.id);
    } finally {
      setIsDeleting(false);
      setServicoParaDeletar(null);
    }
  };

  const handleStatusChange = async (servico, novoStatus) => {
    const currentUser = await base44.auth.me();
    const statusAnterior = servico.status || 'aberto';
    
    if (novoStatus === 'agendado') {
      setServicoParaReagendar(servico);
      setShowReagendarModal(true);
    } else if (novoStatus === 'concluido') {
      setServicoParaConcluir(servico);
      setShowConclusaoModal(true);
    } else {
      await base44.entities.AlteracaoStatus.create({
        servico_id: servico.id,
        status_anterior: statusAnterior,
        status_novo: novoStatus,
        usuario: currentUser?.email,
        data_alteracao: new Date().toISOString(),
        tipo_registro: 'servico'
      });
      
      updateMutation.mutate({ 
        id: servico.id, 
        data: {
          status: novoStatus,
          usuario_atualizacao_status: currentUser?.email,
          data_atualizacao_status: new Date().toISOString()
        }
      });
      toast.success(`Status alterado para ${novoStatus}`);
    }
  };

  // tipoServicoAtualizado: vem preenchido quando o modal exigiu a marca do ar
  // (instalação sem marca não pode ser concluída) — grava antes de tudo para
  // que o snapshot e o Atendimento já levem a marca.
  const handleConfirmarConclusao = async (observacoes, pagouDinheiro = false, tipoServicoAtualizado = null) => {
    if (!servicoParaConcluir) return;
    // BLOQUEIO DE RE-ENTRADA: ref sincrono evita disparar 2x via double-click,
    // mesmo durante os 10-15s dos Passos 2-5 (onde updateMutation.isPending nao cobre).
    if (isConcluindoRef.current) {
      toast.info('⏳ Já tem uma conclusão em andamento, aguarde…');
      return;
    }
    isConcluindoRef.current = true;
    setIsConcluindo(true);
    // Limpa snapshot do estado IMEDIATAMENTE para evitar que cliques subsequentes
    // entrem aqui antes do try/finally rodar (servicoParaConcluir e do useState).
    const servicoSnapshot = tipoServicoAtualizado
      ? { ...servicoParaConcluir, tipo_servico: tipoServicoAtualizado }
      : { ...servicoParaConcluir };
    setServicoParaConcluir(null);

    // Helper: tenta uma operacao ate N vezes com delay entre tentativas.
    // Lanca erro se TODAS as tentativas falharem.
    const comRetry = async (label, fn, max = 3) => {
      for (let i = 1; i <= max; i++) {
        try { return await fn(); }
        catch (err) {
          if (i === max) {
            console.error(`[conclusao] ${label} falhou apos ${max} tentativas:`, err);
            throw err;
          }
          console.warn(`[conclusao] ${label} tentativa ${i} falhou, retry em 800ms...`, err?.message);
          await new Promise(r => setTimeout(r, 800));
        }
      }
    };

    try {
      const user = await base44.auth.me();
      const statusAnterior = servicoSnapshot.status || 'aberto';
      const agora = new Date().toISOString();

      // Servico que SO contem tipos ignorados (ex: "Ver defeito" sozinho) nao gera
      // atendimento, comissoes, historico nem preventiva. Mas se o tecnico editar
      // e adicionar outro servico (ex: "Ver defeito + Limpeza 9k"), gera tudo normal.
      const isVerDefeito = isApenasTiposIgnorados(servicoSnapshot.tipo_servico);

      // Em que passo estamos. Quando a conclusao quebra no meio, o unico
      // vestigio hoje e um toast vermelho que some — e quem conclui e o
      // tecnico, no campo, que raramente relata. Sem saber o passo, o que
      // sobra e adivinhar pela tela depois (ja levou a diagnostico errado).
      //
      // So os passos que NAO tratam o proprio erro chegam ao catch de fora:
      // concluir o servico, criar o atendimento e o fechamento. Comissao e
      // cobranca tem catch proprio e avisam com as palavras deles.
      let passoAtual = 'concluir o serviço';

      // Decidido ANTES do update por causa da trava logo abaixo.
      // Serviço executado pelo próprio ADM: cobra o cliente normalmente
      // (Passo 4 cria o PagamentoCliente), mas NÃO gera comissão.
      const comissaoHabilitada = servicoSnapshot.gerar_comissao !== false
        && !ehEquipeAdm(servicoSnapshot.equipe_id)
        && !!servicoSnapshot.equipe_id
        && !!servicoSnapshot.valor
        && !servicoSnapshot.comissao_gerada;

      // Serviço de equipe concluído SEM preço: a comissão não sai agora,
      // porque não há valor para calcular percentual. E definir o preço
      // depois também não gera — o preço fica na cobrança do cliente, o
      // serviço continua valendo zero. Antes isso passava em silêncio e o
      // técnico simplesmente perdia a comissão (foi o caso do Antenor).
      const semPrecoComEquipe = servicoSnapshot.gerar_comissao !== false
        && !ehEquipeAdm(servicoSnapshot.equipe_id)
        && !!servicoSnapshot.equipe_id
        && !servicoSnapshot.valor
        && !servicoSnapshot.comissao_gerada;

      // ===== PASSO 1: Atualizar Servico para concluido (BLOQUEANTE com retry) =====
      //
      // comissao_gerada vai JUNTO com a conclusão, de propósito: existe um
      // workflow no Base44 ("Gerar Comissões ao Concluir Serviço") que dispara
      // a cada update de Servico e chama a função gerarComissoes. Essa função e
      // este código criavam lançamentos em paralelo: os dois liam "ainda não
      // tem lançamento" antes de qualquer um gravar, e o técnico acabava com a
      // comissão lançada DUAS VEZES no mesmo serviço.
      //
      // gerarComissoes já desiste quando comissao_gerada é true. Marcando a
      // flag no mesmo update que conclui o serviço, o workflow nasce vendo a
      // trava fechada e sai sem gravar nada — quem gera a comissão é só o
      // código daqui, que é o que sabe excluir assalariado, oculto e
      // ex-funcionário da divisão.
      toast.info('⏳ Concluindo serviço...', { id: 'conclusao-progresso', duration: 30000 });
      await comRetry('servico-update', () => updateMutation.mutateAsync({
        id: servicoSnapshot.id,
        silencioso: true,
        data: {
          ...servicoSnapshot,
          status: 'concluido',
          observacoes_conclusao: observacoes,
          usuario_atualizacao_status: user?.email,
          data_atualizacao_status: agora,
          ...(comissaoHabilitada ? { comissao_gerada: true } : {}),
        }
      }));
      // A lista de serviços é recarregada UMA vez só, no fim (ou no catch, se
      // algo falhar no meio). Antes havia uma invalidação aqui também, e o
      // técnico esperava dois recarregamentos completos por conclusão.

      // ===== FLUXO VER-DEFEITO: cria Atendimento + deleta Servico (BLOQUEANTE) =====
      if (isVerDefeito) {
        toast.info('⏳ Registrando visita de verificação...', { id: 'conclusao-progresso', duration: 30000 });
        await comRetry('atendimento-verdefeito', () => base44.entities.Atendimento.create({
          servico_id: servicoSnapshot.id,
          os_numero: servicoSnapshot.os_numero || '',
          cliente_nome: servicoSnapshot.cliente_nome,
          cpf: servicoSnapshot.cpf || '',
          telefone: servicoSnapshot.telefone || '',
          endereco: servicoSnapshot.endereco || '',
          latitude: servicoSnapshot.latitude || null,
          longitude: servicoSnapshot.longitude || null,
          data_atendimento: servicoSnapshot.data_programada,
          horario: servicoSnapshot.horario || '',
          dia_semana: servicoSnapshot.dia_semana || '',
          tipo_servico: servicoSnapshot.tipo_servico,
          descricao: servicoSnapshot.descricao || '',
          valor: servicoSnapshot.valor || 0,
          observacoes_conclusao: observacoes || '',
          equipe_id: servicoSnapshot.equipe_id || '',
          equipe_nome: servicoSnapshot.equipe_nome || '',
          usuario_conclusao: user?.email,
          data_conclusao: agora,
          google_maps_link: servicoSnapshot.google_maps_link || '',
          detalhes: JSON.stringify({
            tipo_visita: 'verificacao_apenas',
            observacoes_conclusao: observacoes || null,
            usuario_conclusao: user?.email,
            data_conclusao: agora,
          }),
        }));
        await comRetry('servico-delete', () => base44.entities.Servico.delete(servicoSnapshot.id));
        queryClient.invalidateQueries({ queryKey: ['servicos'] });
        queryClient.invalidateQueries({ queryKey: ['atendimentos'] });
        toast.dismiss('conclusao-progresso');
        toast.success('✅ Visita de verificação registrada (sem comissão).');
        setShowConclusaoModal(false);
        setServicoParaConcluir(null);
        return;
      }

      // ===== Adianta os downloads grandes (so velocidade) =====
      //
      // Estas duas listas sao as chamadas mais pesadas da conclusao e so sao
      // usadas nos passos 3 e 5. Disparando aqui, o download corre EM
      // PARALELO com os passos 2-4 em vez de somar ao tempo que o tecnico
      // fica olhando a tela. Sao exatamente as mesmas chamadas de antes, so
      // que comecadas mais cedo — o conteudo nao muda.
      //
      // Ficam DEPOIS do ver-defeito de proposito: aquele fluxo retorna antes
      // e nao usa nenhuma das duas.
      const usuariosPromise = comissaoHabilitada
        ? listAll('User').catch(() => [])
        : null;
      const clientesPromise = servicoSnapshot.sem_registro_cliente
        ? null
        : listAll('Cliente');
      // Sem este catch solto, uma falha no download viraria "unhandled
      // rejection" antes de o Passo 5 chegar a tratar. O erro real continua
      // sendo tratado la dentro, igual a antes.
      if (clientesPromise) clientesPromise.catch(() => {});

      // ===== PASSO 2: Criar Atendimento (BLOQUEANTE com retry) =====
      passoAtual = 'criar o atendimento';
      toast.info('⏳ Criando atendimento...', { id: 'conclusao-progresso', duration: 30000 });
      const historicoStatus = await base44.entities.AlteracaoStatus
        .filter({ servico_id: servicoSnapshot.id }, 'data_alteracao').catch(() => []);
      const detalhesCompletos = {
        dados_ordem_servico: {
          id: servicoSnapshot.id,
          cliente_nome: servicoSnapshot.cliente_nome,
          cpf: servicoSnapshot.cpf || null,
          telefone: servicoSnapshot.telefone || null,
          endereco: servicoSnapshot.endereco || null,
          latitude: servicoSnapshot.latitude || null,
          longitude: servicoSnapshot.longitude || null,
          tipo_servico: servicoSnapshot.tipo_servico,
          descricao: servicoSnapshot.descricao || null,
          valor: servicoSnapshot.valor || 0,
          data_programada: servicoSnapshot.data_programada || null,
          horario: servicoSnapshot.horario || null,
          dia_semana: servicoSnapshot.dia_semana || null,
          equipe_id: servicoSnapshot.equipe_id || null,
          equipe_nome: servicoSnapshot.equipe_nome || null,
          google_maps_link: servicoSnapshot.google_maps_link || null,
          data_criacao: servicoSnapshot.created_date || null,
        },
        observacoes_conclusao: observacoes || null,
        usuario_conclusao: user?.email,
        data_conclusao: agora,
        historico_status: (historicoStatus || []).map(h => ({
          status_anterior: h.status_anterior,
          status_novo: h.status_novo,
          usuario: h.usuario,
          data_alteracao: h.data_alteracao,
        })),
      };
      const atendimentoCriado = await comRetry('atendimento-create', () =>
        base44.entities.Atendimento.create({
          servico_id: servicoSnapshot.id,
          os_numero: servicoSnapshot.os_numero || '',
          cliente_nome: servicoSnapshot.cliente_nome,
          cpf: servicoSnapshot.cpf || '',
          telefone: servicoSnapshot.telefone || '',
          endereco: servicoSnapshot.endereco || '',
          latitude: servicoSnapshot.latitude || null,
          longitude: servicoSnapshot.longitude || null,
          data_atendimento: servicoSnapshot.data_programada,
          horario: servicoSnapshot.horario || '',
          dia_semana: servicoSnapshot.dia_semana || '',
          tipo_servico: servicoSnapshot.tipo_servico,
          descricao: servicoSnapshot.descricao || '',
          valor: servicoSnapshot.valor || 0,
          observacoes_conclusao: observacoes || '',
          equipe_id: servicoSnapshot.equipe_id || '',
          equipe_nome: servicoSnapshot.equipe_nome || '',
          usuario_conclusao: user?.email,
          data_conclusao: agora,
          google_maps_link: servicoSnapshot.google_maps_link || '',
          detalhes: JSON.stringify(detalhesCompletos),
        })
      );

      // ===== PASSO 3: Gerar Comissao (BLOQUEANTE com retry) =====
      // comissaoHabilitada foi decidido antes do Passo 1 (ver a trava lá).
      let tecnicosComissionados = 0;
      if (comissaoHabilitada) {
       try {
        toast.info('⏳ Lançando comissões dos técnicos...', { id: 'conclusao-progresso', duration: 30000 });
        // Técnico recém-cadastrado só existe em User — sem registro em
        // TecnicoFinanceiro ele ficaria de FORA da comissão deste serviço.
        // Provisiona os faltantes da equipe (saldo zero) antes de buscar.
        // Lista de usuarios ja adiantada la em cima — aqui so espera chegar.
        // Antes esta mesma lista era baixada DUAS vezes por conclusao: uma
        // dentro do provisionamento e outra logo abaixo.
        const usuariosApp = usuariosPromise ? await usuariosPromise : [];
        try {
          await provisionarTecnicosFinanceiro({
            apenasEquipeId: servicoSnapshot.equipe_id,
            // Reaproveita o download. Se ele falhou (lista vazia), deixa o
            // provisionamento buscar sozinho, exatamente como antes.
            ...(usuariosApp.length > 0
              ? { usuarios: usuariosApp, listaCompleta: true }
              : {}),
          });
        } catch (e) {
          console.error('[conclusao] provisionar técnicos falhou:', e);
        }
        const tecnicosEquipe = await base44.entities.TecnicoFinanceiro.filter({ equipe_id: servicoSnapshot.equipe_id });
        // Só recebe comissão quem é usuário ATIVO do app, não está oculto e
        // não é assalariado. Sem isto, ex-funcionário cujo cadastro financeiro
        // continuava na equipe seguia ganhando % de serviços novos.
        const tecnicos = filtrarTecnicosParaComissao(tecnicosEquipe, usuariosApp);
        if (!tecnicos || tecnicos.length === 0) {
          // Equipe só com assalariado(s)/ex-funcionário é situação NORMAL.
          if (tecnicosEquipe && tecnicosEquipe.length > 0) {
            toast.info('💼 Nenhum técnico comissionado ativo nesta equipe — sem comissão por serviço.');
          } else {
            toast.error(`⚠️ Comissão não gerada: nenhum técnico na equipe "${servicoSnapshot.equipe_nome || servicoSnapshot.equipe_id}"`);
          }
        } else {
          const valorTotal = servicoSnapshot.valor;
          const comissao = await calcularComissao(servicoSnapshot.tipo_servico, valorTotal, queryClient);
          // O valor por tecnico NAO pode mais ser calculado aqui fora: cada
          // tecnico pode ter percentual proprio (ex.: Equipe 2 = 29% + 5%).
          // Fica dentro do laco, por pessoa.

          // Dedup por id OU NOME: a função backend (gerarComissoes) grava
          // tecnico_id = e-mail do User; aqui usamos TecnicoFinanceiro.tecnico_id.
          // Quando divergem, o dedup só por id deixava o MESMO técnico com 2
          // lançamentos de valores diferentes no mesmo serviço.
          const normDedup = (s) => (s || '').trim().toLowerCase();
          const lancsDoServico = await base44.entities.LancamentoFinanceiro
            .filter({ servico_id: servicoSnapshot.id })
            .catch(() => []);
          for (const tec of tecnicos) {
            const ja = (lancsDoServico || []).some(l =>
              normDedup(l.tecnico_id) === normDedup(tec.tecnico_id) ||
              (l.tecnico_nome && tec.tecnico_nome && normDedup(l.tecnico_nome) === normDedup(tec.tecnico_nome)));
            if (ja) continue;

            // Percentual DESTE tecnico: cadastro do usuario > espelho no
            // TecnicoFinanceiro > Tabela de Servicos.
            //
            // O espelho NAO e luxo: quem conclui e o tecnico, e a sessao dele
            // normalmente nao lista User (usuariosApp vem vazio). Sem o
            // espelho, o percentual proprio dele seria ignorado aqui.
            const percTec = percentualDoTecnico(
              acharUsuarioDoTecnico(tec, usuariosApp), tec, comissao.percentual_tecnico);
            const valorComissaoTecnico = valorTotal * (percTec / 100);

            await comRetry(`lancamento-${tec.tecnico_id}`, () =>
              base44.entities.LancamentoFinanceiro.create({
                servico_id: servicoSnapshot.id,
                equipe_id: servicoSnapshot.equipe_id,
                equipe_nome: servicoSnapshot.equipe_nome || '',
                tecnico_id: tec.tecnico_id,
                tecnico_nome: tec.tecnico_nome,
                cliente_nome: servicoSnapshot.cliente_nome,
                tipo_servico: servicoSnapshot.tipo_servico,
                valor_total_servico: valorTotal,
                percentual_equipe: comissao.percentual_equipe,
                valor_comissao_equipe: comissao.valor_comissao_equipe,
                percentual_tecnico: percTec,
                valor_comissao_tecnico: valorComissaoTecnico,
                status: 'pendente',
                data_geracao: agora,
                usuario_geracao: user?.email,
              })
            );
            lancsDoServico.push({ tecnico_id: tec.tecnico_id, tecnico_nome: tec.tecnico_nome });
            await comRetry(`tecnico-fin-${tec.tecnico_id}`, () =>
              base44.entities.TecnicoFinanceiro.update(tec.id, {
                credito_pendente: (tec.credito_pendente || 0) + valorComissaoTecnico,
                total_ganho: (tec.total_ganho || 0) + valorComissaoTecnico,
                data_ultima_atualizacao: agora,
              })
            );
            tecnicosComissionados++;
          }
          // A trava ja foi gravada no Passo 1; nao precisa gravar de novo.
        }
       } catch (errComissao) {
        // A trava foi fechada no Passo 1 para o workflow do backend nao gerar
        // lancamento em paralelo. Se a geracao daqui falhou, a trava precisa
        // ser reaberta: senao ninguem gera e o tecnico fica sem a comissao.
        console.error('[conclusao] falha ao lançar comissões:', errComissao);
        try {
          await base44.entities.Servico.update(servicoSnapshot.id, { comissao_gerada: false });
        } catch (errLiberar) {
          console.error('[conclusao] falha ao reabrir a trava de comissão:', errLiberar);
        }
        toast.error(
          '⚠️ O serviço foi concluído, mas a comissão NÃO foi lançada. ' +
          'Abra Relatório de Comissões e confira — pode ser preciso lançar à mão.',
          { duration: 14000 }
        );
       }
      }

      // ===== PASSO 4: Criar PagamentoCliente (NAO-BLOQUEANTE com retry) =====
      // Passo 1-3 (servico concluido + atendimento + comissao) ja foram persistidos.
      // Se a criacao do PagamentoCliente falhar, NAO abortamos a conclusao: o
      // servico ja esta concluido. Em vez disso, marcamos a falha, avisamos os
      // ADMs com o caminho de retentativa ("Verificar faltantes") e seguimos.
      toast.info('⏳ Registrando pagamento do cliente...', { id: 'conclusao-progresso', duration: 30000 });
      // pagamentoClienteOk = true quando ja existe um pagamento ativo OU acabamos
      // de criar um. false = ficou faltando e o ADM precisa retentar.
      let pagamentoClienteOk = false;
      try {
        // GUARD: nao criar PagamentoCliente orfao (sem atendimento_id).
        if (!atendimentoCriado?.id) {
          throw new Error('Atendimento nao foi criado — abortando criacao de PagamentoCliente para evitar orfao.');
        }
        // PROTECAO 1: respeitar exclusao manual do ADM.
        // Filtra LOCALMENTE em JS (nao confia no .filter({excluido_manual:true})
        // do Base44 que pode comportar errado se o campo for undefined em
        // registros antigos antes do schema ser atualizado).
        const todosDoServico = await base44.entities.PagamentoCliente
          .filter({ servico_id: servicoSnapshot.id })
          .catch(() => []);
        const excluidoPeloAdm = (todosDoServico || []).filter(r => r.excluido_manual === true);
        const ativoExistente = (todosDoServico || []).find(r => r.arquivado !== true && r.excluido_manual !== true);
        console.log('[conclusao] PagamentoCliente check servico_id', servicoSnapshot.id, {
          total: todosDoServico?.length || 0,
          excluidoPeloAdm: excluidoPeloAdm.length,
          ativoExistente: !!ativoExistente,
        });
        if (excluidoPeloAdm.length > 0) {
          console.warn('[conclusao] servico_id', servicoSnapshot.id, 'tem pagamento excluido pelo ADM — pulando criacao');
          pagamentoClienteOk = true; // decisao deliberada do ADM, nao e falha
        } else if (ativoExistente) {
          console.warn('[conclusao] servico_id', servicoSnapshot.id, 'ja tem PagamentoCliente ativo — pulando criacao');
          pagamentoClienteOk = true;
        } else {
          // SEMPRE 0 (sem preço) — o ADM precifica MANUALMENTE em Pagamentos de Clientes.
          // O serviço chega "aguardando preço"; valor 0 nao conta no Faturado ate
          // ser precificado. Valor do servico (servicoSnapshot.valor) e usado SO para
          // calcular comissao dos tecnicos, NAO para cobrar do cliente. Sao precos diferentes.
          await comRetry('pagamento-create', () =>
            base44.entities.PagamentoCliente.create({
              atendimento_id: atendimentoCriado?.id || '',
              servico_id: servicoSnapshot.id,
              cliente_nome: servicoSnapshot.cliente_nome || '',
              telefone: servicoSnapshot.telefone || '',
              tipo_servico: servicoSnapshot.tipo_servico || '',
              data_conclusao: agora,
              valor_total: 0,
              valor_pago: 0,
              status: 'pendente',
              equipe_nome: servicoSnapshot.equipe_nome || '',
              historico_pagamentos: [],
            })
          );
          pagamentoClienteOk = true;
          console.log('[conclusao] PagamentoCliente CRIADO para servico_id', servicoSnapshot.id);
        }
      } catch (errPag) {
        // NAO rethrow: a conclusao continua. Avisa os ADMs para retentar.
        console.error('[conclusao] PASSO 4 falhou — PagamentoCliente NAO criado:', errPag);
        try {
          const admins = (usuarios || []).filter(u => u?.role === 'admin' && u?.email);
          await Promise.all(admins.map(adm =>
            base44.entities.Notificacao.create({
              usuario_email: adm.email,
              titulo: '⚠️ Pagamento do cliente não gerado',
              mensagem: `O serviço de "${servicoSnapshot.tipo_servico || 'tipo nao informado'}" para ${servicoSnapshot.cliente_nome || 'cliente'} foi concluído, mas o registro de cobrança falhou. Abra Pagamentos de Clientes › "🔍 Verificar faltantes" › "Sincronizar todos" para gerar.`,
              tipo: 'pagamento_agendado',
              atendimento_id: servicoSnapshot.id,
              cliente_nome: servicoSnapshot.cliente_nome || '',
              lida: false,
            }).catch(e => console.error('[conclusao] falha ao notificar ADM da pendencia:', adm.email, e))
          ));
          queryClient.invalidateQueries({ queryKey: ['notificacoes'] });
        } catch (errNotif) {
          console.error('[conclusao] erro ao notificar ADMs da falha do Passo 4:', errNotif);
        }
      }

      // Passos 3 e 4 tratam o proprio erro e nao sobem para o catch de fora;
      // dali em diante o que pode estourar e o fechamento da conclusao.
      passoAtual = 'finalizar a conclusão';

      // ===== PASSO 5: Atualizar Preventiva do Cliente (BLOQUEANTE) =====
      if (!servicoSnapshot.sem_registro_cliente) {
        // Sem marcar o passo aqui de proposito: o Passo 5 tem try/catch
        // proprio e nunca chega ao catch de fora, entao a marca nunca seria
        // lida — so daria a impressao de que a falha veio daqui.
        toast.info('⏳ Atualizando preventiva...', { id: 'conclusao-progresso', duration: 30000 });
        try {
          // Download ja adiantado la em cima; aqui so colhe o resultado.
          const todosClientes = await (clientesPromise || listAll('Cliente'));
          // Matching robusto: telefone normalizado (ignora 55/DDD/9 extra) com
          // fallback para nome fuzzy (sem acento, case-insensitive). Antes o
          // match exato de telefone/nome falhava silenciosamente e o cliente
          // nunca recebia proxima_manutencao — sumindo de Preventivas Futuras.
          const clienteMatch = acharClientePorIdentidade(todosClientes, {
            nome: servicoSnapshot.cliente_nome,
            telefone: servicoSnapshot.telefone,
          });
          if (clienteMatch) {
            const dataConc = servicoSnapshot.data_programada || new Date().toISOString().split('T')[0];
            const proxima = new Date(dataConc);
            proxima.setMonth(proxima.getMonth() + 6);
            const novasDatas = {
              ultima_manutencao: dataConc,
              proxima_manutencao: proxima.toISOString().split('T')[0],
            };
            await base44.entities.Cliente.update(clienteMatch.id, novasDatas);
            // Corrige o cliente direto no cache em vez de invalidar a lista
            // toda: invalidar obrigava a rebaixar a tabela inteira de
            // clientes depois de CADA conclusão, so porque um registro
            // mudou. Aqui o cache fica com exatamente o mesmo conteudo que
            // viria do servidor, sem custo de rede.
            queryClient.setQueryData(['clientes'], (antigos) =>
              Array.isArray(antigos)
                ? antigos.map(c => (c.id === clienteMatch.id ? { ...c, ...novasDatas } : c))
                : antigos);
          }
        } catch (err) {
          console.warn('[conclusao] preventiva nao atualizada (nao bloqueia):', err?.message);
        }
      }

      // ===== TUDO CRITICO OK — fecha modal e mostra sucesso =====
      toast.dismiss('conclusao-progresso');
      setShowConclusaoModal(false);
      setServicoParaConcluir(null);
      setServicoConcluido({ ...servicoSnapshot, observacoes_conclusao: observacoes, isConclusao: true });
      setShowCompartilharModal(true);
      queryClient.invalidateQueries({ queryKey: ['servicos'] });
      queryClient.invalidateQueries({ queryKey: ['atendimentos'] });
      queryClient.invalidateQueries({ queryKey: ['pagamentos-clientes'] });
      queryClient.invalidateQueries({ queryKey: ['lancamentosFinanceiros'] });
      queryClient.invalidateQueries({ queryKey: ['tecnicosFinanceiros'] });
      // `clientes` não entra aqui: o único cliente que a conclusão altera já
      // foi corrigido no cache no Passo 5.
      if (semPrecoComEquipe) {
        toast.warning(
          '⚠️ Serviço concluído SEM preço — a comissão do técnico não foi lançada. ' +
          'Defina o preço em Pagamentos de Clientes e depois use ' +
          'Financeiro › "🔍 Comissões faltantes" para lançar.',
          { duration: 16000 }
        );
      }

      const detalhesSucesso = [`✅ Serviço concluído`];
      if (tecnicosComissionados > 0) detalhesSucesso.push(`💰 ${tecnicosComissionados} comissão(ões)`);
      if (pagamentoClienteOk) {
        detalhesSucesso.push('💳 Pagamento registrado');
        toast.success(detalhesSucesso.join(' · '));
      } else {
        // Passo 4 falhou — conclusao seguiu, mas o ADM foi notificado para retentar.
        detalhesSucesso.push('⚠️ cobrança pendente');
        toast.warning(`${detalhesSucesso.join(' · ')} — gere em Pagamentos › "Verificar faltantes".`, { duration: 10000 });
      }

      // ===== BACKGROUND: operacoes nao-criticas (nao bloqueiam UI) =====
      // AlteracaoStatus, Notificacao para ADMs, Notificacao de pagamento em dinheiro
      Promise.all([
        base44.entities.AlteracaoStatus.create({
          servico_id: servicoSnapshot.id,
          status_anterior: statusAnterior,
          status_novo: 'concluido',
          usuario: user?.email,
          data_alteracao: agora,
          tipo_registro: 'servico'
        }).catch(err => console.error('Erro AlteracaoStatus:', err)),
        (async () => {
          try {
            const admins = (usuarios || []).filter(u => u?.role === 'admin' && u?.email);
            if (admins.length === 0) return;
            await Promise.all(admins.map(adm =>
              base44.entities.Notificacao.create({
                usuario_email: adm.email,
                titulo: '💲 Definir preço do serviço',
                mensagem: `Serviço de "${servicoSnapshot.tipo_servico || 'tipo nao informado'}" para ${servicoSnapshot.cliente_nome || 'cliente'} concluído. Defina o preço em Pagamentos de Clientes.`,
                tipo: 'pagamento_agendado',
                atendimento_id: servicoSnapshot.id,
                cliente_nome: servicoSnapshot.cliente_nome || '',
                lida: false,
              })
            ));
            queryClient.invalidateQueries({ queryKey: ['notificacoes'] });
          } catch (err) { console.error('Erro ao notificar ADMs:', err); }
        })(),
        (pagouDinheiro ? base44.functions.invoke('notificarPagamentoDinheiro', {
          cliente_nome: servicoSnapshot.cliente_nome,
          tipo_servico: servicoSnapshot.tipo_servico,
          valor: servicoSnapshot.valor,
          atendimento_id: servicoSnapshot.id,
        }).catch(err => console.error('Erro notificar dinheiro:', err)) : Promise.resolve()),
      ]).catch(err => console.error('Erro em background:', err));

    } catch (error) {
      toast.dismiss('conclusao-progresso');
      console.error('Erro ao concluir serviço no passo:', passoAtual, error);
      // O serviço já foi concluído no Passo 1 mesmo que algo depois falhe —
      // a lista precisa mostrar isso. Era o papel da invalidação que ficava
      // no meio do caminho.
      queryClient.invalidateQueries({ queryKey: ['servicos'] });

      const motivo = error?.message || 'erro desconhecido';
      toast.error(
        `⚠️ Falha ao ${passoAtual}: ${motivo}. O serviço foi concluído, mas pode ` +
        `ter ficado sem cobrança e sem comissão. Use "Verificar faltantes" em ` +
        `Pagamentos e "Comissões faltantes" em Financeiro.`,
        { duration: 16000 }
      );

      // REGISTRO PERMANENTE. Quem conclui e o tecnico, no campo: o toast
      // some e ninguem fica sabendo em que passo quebrou. Sem isso, a unica
      // pista depois e o estado da tela — que ja induziu a diagnostico
      // errado mais de uma vez. Aqui fica gravado o passo e o motivo.
      try {
        const admins = (usuarios || []).filter(u => u?.role === 'admin' && u?.email);
        await Promise.all(admins.map(adm =>
          base44.entities.Notificacao.create({
            usuario_email: adm.email,
            titulo: '⚠️ Conclusão falhou no meio',
            mensagem:
              `Serviço de "${servicoSnapshot.tipo_servico || 'tipo nao informado'}" para ` +
              `${servicoSnapshot.cliente_nome || 'cliente'} foi concluído, mas falhou ao ` +
              `${passoAtual}. Motivo: ${motivo}. Confira "Verificar faltantes" em ` +
              `Pagamentos e "Comissões faltantes" em Financeiro.`,
            tipo: 'pagamento_agendado',
            atendimento_id: servicoSnapshot.id,
            cliente_nome: servicoSnapshot.cliente_nome || '',
            lida: false,
          })
        ));
        queryClient.invalidateQueries({ queryKey: ['notificacoes'] });
      } catch (errNotif) {
        console.error('[conclusao] falha ao registrar o erro para os ADMs:', errNotif);
      }
    } finally {
      // Libera lock sempre — sucesso, falha ou exception inesperada.
      isConcluindoRef.current = false;
      setIsConcluindo(false);
    }
  };

  const handleReagendar = async (novaData, horario) => {
    if (!servicoParaReagendar) return;
    
    try {
      const currentUser = await base44.auth.me();
      const statusAnterior = servicoParaReagendar.status || 'aberto';
      const novoStatus = (statusAnterior === 'agendado' || statusAnterior === 'reagendado') ? 'reagendado' : 'agendado';
      
      const dataObj = parseISO(novaData);
      const diaSemanaFormatado = format(dataObj, 'EEEE', { locale: ptBR });
      const diaSemana = diaSemanaFormatado.charAt(0).toUpperCase() + diaSemanaFormatado.slice(1);
      
      // Registrar alteração de status em background
      base44.entities.AlteracaoStatus.create({
        servico_id: servicoParaReagendar.id,
        status_anterior: statusAnterior,
        status_novo: novoStatus,
        usuario: currentUser?.email,
        data_alteracao: new Date().toISOString(),
        tipo_registro: 'servico'
      }).catch(err => console.error('Erro ao registrar alteração:', err));
      
      // Atualizar serviço
      await updateMutation.mutateAsync({ 
        id: servicoParaReagendar.id, 
        data: { 
          data_programada: novaData,
          horario: horario,
          dia_semana: diaSemana,
          status: novoStatus,
          usuario_atualizacao_status: currentUser?.email,
          data_atualizacao_status: new Date().toISOString()
        } 
      });
      
      setShowReagendarModal(false);
      setServicoParaReagendar(null);
      toast.success(`Serviço ${novoStatus} com sucesso! 📅`);
    } catch (error) {
      console.error('Erro ao reagendar:', error);
      toast.error('Erro ao reagendar serviço: ' + (error.message || 'Tente novamente'));
    }
  };

  // equipe_id vem direto do auth.me() — sem depender da lista de usuários
  const equipeIdUsuario = currentUser?.equipe_id || null;

  const filteredServicos = servicos.filter(s => {
    if (loadingUser) return false;
    if (!isAdmin) {
      if (equipeIdUsuario) {
        if (s.equipe_id !== equipeIdUsuario) return false;
      } else {
        if (s.equipe_id) return false;
      }
    }

    // Filtro de equipe para admin
    if (isAdmin && equipeFilter !== 'todas') {
      if (s.equipe_id !== equipeFilter) return false;
    }

    // Serviços concluídos nunca aparecem na agenda
    if (s.status === 'concluido') return false;

    // Serviços abertos ou em andamento ficam SEMPRE na agenda, independente da data
    if (s.status === 'aberto' || s.status === 'andamento') {
      return matchClienteSearch(s.cliente_nome, s.telefone, debouncedSearch);
    }

    // Serviços agendados/reagendados: mostrar os de hoje em diante E os em atraso (ainda não concluídos)
    // Serviços em atraso ficam visíveis até serem concluídos ou reagendados
    return matchClienteSearch(s.cliente_nome, s.telefone, debouncedSearch);
  });

  // Separa por semana: semana atual (default), futuros (toggle) e atrasados (sempre visiveis)
  const inicioSemanaAtual = startOfWeek(new Date(), { weekStartsOn: 1 });
  const fimSemanaAtual = endOfWeek(new Date(), { weekStartsOn: 1 });

  const servicosTodos = filteredServicos.filter(s => s.data_programada);
  const servicosSemData = filteredServicos.filter(s => !s.data_programada);

  // Atrasados (data passada, nao concluido) sempre aparecem na semana atual
  // para nao serem esquecidos. Futuros so aparecem quando o toggle esta ativo.
  const servicosSemanaAtual = servicosTodos.filter(s => {
    try {
      const d = parseISO(s.data_programada);
      // Inclui semana atual + qualquer servico atrasado (data < inicio da semana)
      return isWithinInterval(d, { start: inicioSemanaAtual, end: fimSemanaAtual })
        || d < inicioSemanaAtual;
    } catch { return false; }
  });
  const servicosFuturos = servicosTodos.filter(s => {
    try {
      const d = parseISO(s.data_programada);
      return isAfter(d, fimSemanaAtual);
    } catch { return false; }
  });

  // Lista renderizada nos cards de dia depende do toggle
  const servicosComData = verFuturos ? servicosFuturos : servicosSemanaAtual;

  // ===== Concluídos da semana (painel ADM com exclusão TOTAL) =====
  // Usa data_conclusao (fallback data_programada) dentro da semana atual.
  const concluidosDaSemana = !isAdmin ? [] : servicos
    .filter(s => {
      if (s.status !== 'concluido') return false;
      const ref = s.data_conclusao || s.data_programada;
      if (!ref) return false;
      try {
        return isWithinInterval(parseISO(ref), { start: inicioSemanaAtual, end: fimSemanaAtual });
      } catch { return false; }
    })
    .sort((a, b) => new Date(b.data_conclusao || b.data_programada || 0) - new Date(a.data_conclusao || a.data_programada || 0));

  const fmtBRL = (v) => (v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

  // Abre o diálogo e busca a PRÉVIA (o que será apagado) no backend
  const abrirExclusaoTotal = async (servico) => {
    setExclusaoTotal({ servico, resumo: null, confirmado: false, executando: false });
    try {
      const resp = await base44.functions.invoke('excluirServicoCompleto', {
        servico_id: servico.id, modo: 'contar',
      });
      const data = resp?.data;
      if (!data || data.success !== true) throw new Error(data?.error || 'Falha ao carregar a prévia');
      setExclusaoTotal(prev => (prev && prev.servico?.id === servico.id) ? { ...prev, resumo: data } : prev);
    } catch (err) {
      toast.error('Erro ao preparar exclusão: ' + (err?.response?.data?.error || err.message));
      setExclusaoTotal(null);
    }
  };

  const executarExclusaoTotal = async () => {
    if (!exclusaoTotal?.servico) return;
    setExclusaoTotal(prev => ({ ...prev, executando: true }));
    try {
      const resp = await base44.functions.invoke('excluirServicoCompleto', {
        servico_id: exclusaoTotal.servico.id, modo: 'executar',
      });
      const data = resp?.data;
      // Nunca declarar sucesso sem confirmação real do servidor
      if (!data || data.success !== true) throw new Error(data?.error || 'O servidor não confirmou a exclusão');
      const d = data.deletados || {};
      toast.success(
        `🗑 Excluído de todos os registros: ${d.atendimentos || 0} atendimento(s), ` +
        `${d.pagamentosCliente || 0} cobrança(s), ${d.lancamentos || 0} comissão(ões).`,
        { duration: 8000 }
      );
      if (data.falhas?.length) {
        toast.warning(`${data.falhas.length} item(ns) não puderam ser apagados — detalhes em Logs de Auditoria.`, { duration: 10000 });
      }
      ['servicos', 'atendimentos', 'pagamentos-clientes', 'lancamentos', 'tecnicos', 'pagamentos', 'minhasComissoes']
        .forEach(k => queryClient.invalidateQueries({ queryKey: [k] }));
      setExclusaoTotal(null);
    } catch (err) {
      toast.error('Erro na exclusão: ' + (err?.response?.data?.error || err.message));
      setExclusaoTotal(prev => prev ? { ...prev, executando: false } : prev);
    }
  };

  // Reset page when filter changes
  React.useEffect(() => { setCurrentPageSemData(1); setExpandedDias({}); }, [debouncedSearch, equipeFilter]);

  const totalPagesSemData = Math.ceil(servicosSemData.length / SERVICOS_POR_PAGINA);
  const paginatedSemData = servicosSemData.slice(
    (currentPageSemData - 1) * SERVICOS_POR_PAGINA,
    currentPageSemData * SERVICOS_POR_PAGINA
  );

  const servicosPorDia = servicosComData.reduce((acc, servico) => {
    const diaSemana = servico.dia_semana || 'Sem dia';
    
    if (!acc[diaSemana]) {
      acc[diaSemana] = [];
    }
    
    acc[diaSemana].push(servico);
    return acc;
  }, {});

  const parseHorario = (h) => {
    if (!h || !h.trim() || !h.includes(':')) return Infinity;
    const [hh, mm] = h.trim().split(':').map(Number);
    return (hh || 0) * 60 + (mm || 0);
  };

  Object.keys(servicosPorDia).forEach(dia => {
    servicosPorDia[dia].sort((a, b) => parseHorario(a.horario) - parseHorario(b.horario));
  });

  const diasDaSemana = [
    'Segunda-feira',
    'Terça-feira',
    'Quarta-feira',
    'Quinta-feira',
    'Sexta-feira',
    'Sábado',
    'Domingo'
  ];

  const diaColors = {
    'Segunda-feira': 'from-blue-500 to-blue-600',
    'Terça-feira': 'from-green-500 to-green-600',
    'Quarta-feira': 'from-yellow-500 to-yellow-600',
    'Quinta-feira': 'from-orange-500 to-orange-600',
    'Sexta-feira': 'from-purple-500 to-purple-600',
    'Sábado': 'from-pink-500 to-pink-600',
    'Domingo': 'from-red-500 to-red-600'
  };

  return (
    <div className="space-y-6">


      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
        <div>
          <h1 className="text-xl sm:text-3xl font-bold text-gray-200">Serviços</h1>
          <p className="text-gray-400 mt-1 text-xs sm:text-sm">
            {verFuturos
              ? `Mostrando serviços agendados para semanas futuras (${servicosFuturos.length})`
              : `Mostrando semana atual: ${format(inicioSemanaAtual, "dd/MM", { locale: ptBR })} – ${format(fimSemanaAtual, "dd/MM", { locale: ptBR })}`}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {isAdmin && (
            <Button
              type="button"
              onClick={() => setVerConcluidos(v => !v)}
              variant="outline"
              className={`h-10 text-xs font-semibold rounded-xl border ${
                verConcluidos
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/25'
                  : 'bg-[#0f1a2b] border-white/10 text-gray-300 hover:bg-white/5'
              }`}
              title="Ver serviços executados nesta semana (com exclusão total)"
            >
              <CheckCircle2 className="w-4 h-4 mr-1.5" />
              Concluídos da semana{concluidosDaSemana.length > 0 ? ` (${concluidosDaSemana.length})` : ''}
            </Button>
          )}
          <Button
            type="button"
            onClick={() => setVerFuturos(v => !v)}
            variant="outline"
            className={`h-10 text-xs font-semibold rounded-xl border ${
              verFuturos
                ? 'bg-amber-500/15 border-amber-500/40 text-amber-300 hover:bg-amber-500/25'
                : 'bg-[#0f1a2b] border-white/10 text-gray-300 hover:bg-white/5'
            }`}
            title={verFuturos ? 'Voltar para a semana atual' : 'Ver serviços agendados para próximas semanas'}
          >
            <Calendar className="w-4 h-4 mr-1.5" />
            {verFuturos
              ? '← Semana Atual'
              : `Próximas semanas${servicosFuturos.length > 0 ? ` (${servicosFuturos.length})` : ''}`}
          </Button>
          <Button
            onClick={() => {
              setEditingServico(null);
              setShowForm(true);
            }}
            className="text-white font-bold" style={{background: 'linear-gradient(135deg, #1e40af, #f59e0b)'}}
          >
            <Plus className="w-5 h-5 mr-2" />
            Novo Serviço
          </Button>
        </div>
      </div>

      {/* Painel ADM: serviços executados na semana, com exclusão TOTAL */}
      {isAdmin && verConcluidos && (
        <div className="rounded-2xl border border-emerald-500/25 bg-emerald-500/5 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-emerald-300 font-semibold text-sm flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4" />
              Serviços executados na semana ({format(inicioSemanaAtual, 'dd/MM', { locale: ptBR })} – {format(fimSemanaAtual, 'dd/MM', { locale: ptBR })})
            </p>
            <span className="text-xs text-gray-400">{concluidosDaSemana.length} serviço(s)</span>
          </div>
          {concluidosDaSemana.length === 0 ? (
            <p className="text-xs text-gray-500 italic">Nenhum serviço concluído nesta semana.</p>
          ) : (
            <div className="space-y-1.5">
              {concluidosDaSemana.map(s => (
                <div key={s.id} className="flex flex-col sm:flex-row sm:items-center gap-2 bg-[#0f1a2b] border border-white/10 rounded-xl px-3 py-2">
                  <div className="flex-1 min-w-0">
                    <p className="text-gray-200 text-sm font-semibold truncate">{s.cliente_nome}</p>
                    <p className="text-gray-500 text-xs truncate">{s.tipo_servico}</p>
                  </div>
                  <div className="flex items-center gap-3 flex-shrink-0">
                    <span className="text-xs text-gray-400 whitespace-nowrap">
                      {(() => { const ref = s.data_conclusao || s.data_programada; try { return format(parseISO(ref), 'dd/MM HH:mm', { locale: ptBR }).replace(' 00:00', ''); } catch { return '-'; } })()}
                    </span>
                    {s.equipe_nome && <span className="text-xs text-blue-400 whitespace-nowrap">👷 {s.equipe_nome}</span>}
                    <span className="text-xs text-emerald-400 font-semibold whitespace-nowrap">{fmtBRL(s.valor)}</span>
                    <button
                      onClick={() => abrirExclusaoTotal(s)}
                      className="px-2.5 py-1.5 rounded-lg text-xs font-bold bg-red-600/90 hover:bg-red-700 text-white flex items-center gap-1.5 whitespace-nowrap"
                      title="Excluir este serviço de TODOS os registros do sistema"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Excluir tudo
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          <p className="text-[11px] text-gray-500">
            ⚠ "Excluir tudo" apaga o serviço de Atendimentos, Histórico, Pagamentos dos Clientes e Comissões, e reverte o crédito dos técnicos. Ação irreversível.
          </p>
        </div>
      )}

      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-500" />
          <Input
            placeholder="Buscar por nome ou telefone..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="pl-10 h-11 bg-[#0f1a2b] border-white/10 text-gray-200 placeholder:text-gray-500"
          />
        </div>
        {isAdmin && (
          <Select value={equipeFilter} onValueChange={setEquipeFilter}>
            <SelectTrigger className="w-full sm:w-48 h-11 bg-[#0f1a2b] border-white/10 text-gray-200">
              <SelectValue placeholder="Todas as Equipes" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="todas">Todas as Equipes</SelectItem>
              {equipes.map(equipe => (
                <SelectItem key={equipe.id} value={equipe.id}>
                  {equipe.nome}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>

      {isLoading || (loadingUser && !isAdmin) ? (
        <div className="flex justify-center items-center py-12">
          <Loader2 className="w-8 h-8 animate-spin text-blue-500" />
        </div>
      ) : filteredServicos.length === 0 ? (
        <div className="text-center py-12 rounded-xl border-2 border-dashed border-white/10 bg-[#152236]">
          <p className="text-gray-400">
            {searchTerm || (isAdmin && equipeFilter !== 'todas')
              ? 'Nenhum serviço encontrado com esses filtros'
              : 'Nenhum serviço cadastrado ainda'
            }
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-7 gap-4">
            {diasDaSemana.map(dia => {
              const servicosDoDia = servicosPorDia[dia] || [];
              const isExpanded = !!expandedDias[dia];
              const visiveis = isExpanded ? servicosDoDia : servicosDoDia.slice(0, SERVICOS_POR_DIA);
              const extras = servicosDoDia.length - SERVICOS_POR_DIA;

              return (
                <div key={dia} className="rounded-xl shadow-sm border border-white/5 overflow-hidden flex flex-col h-full bg-[#152236]">
                  <div className={`bg-gradient-to-r ${diaColors[dia]} px-4 py-3 sticky top-0 z-10`}>
                    <h3 className="font-bold text-white text-center text-sm lg:text-base">
                      {dia}
                    </h3>
                    <p className="text-white/90 text-center text-xs mt-1">
                      {servicosDoDia.length} {servicosDoDia.length === 1 ? 'serviço' : 'serviços'}
                    </p>
                  </div>

                  <div className="p-3 space-y-3 flex-1 overflow-y-auto">
                    {servicosDoDia.length === 0 ? (
                      <p className="text-gray-500 text-center text-sm py-4">
                        Nenhum serviço
                      </p>
                    ) : (
                      <>
                        {visiveis.map(servico => (
                          <div key={servico.id} className="rounded-lg shadow-sm border border-white/5 overflow-hidden bg-[#0f1a2b]">
                            <div className="p-3">
                              <ServicoCard
                                servico={servico}
                                onEdit={handleEdit}
                                onDelete={(isAdmin || hasPermission('servicos_deletar')) ? handleDelete : undefined}
                                onStatusChange={handleStatusChange}
                                onShare={(servico) => {
                                  setServicoConcluido({ ...servico, isConclusao: false });
                                  setShowCompartilharModal(true);
                                }}
                                equipes={equipes}
                                compact
                              />
                            </div>
                          </div>
                        ))}
                        {extras > 0 && (
                          <button
                            onClick={() => setExpandedDias(prev => ({ ...prev, [dia]: !isExpanded }))}
                            className="w-full text-xs font-semibold text-center py-2 rounded-lg border border-dashed border-white/15 text-gray-400 hover:border-blue-500/50 hover:text-blue-300 transition-colors"
                          >
                            {isExpanded ? 'Ver menos' : `Ver mais ${extras}`}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {servicosSemData.length > 0 && (
            <div className="rounded-xl shadow-sm border border-white/5 overflow-hidden bg-[#152236]">
              <div className="px-4 py-3 flex items-center justify-between" style={{ backgroundColor: '#1e3a8a' }}>
                <div className="flex items-center gap-2">
                  <Calendar className="w-5 h-5 text-white" />
                  <h3 className="font-bold text-white">Sem Data Programada</h3>
                </div>
                <Badge className="bg-white/20 text-white border-white/30">
                  {servicosSemData.length}
                </Badge>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 p-4">
                {paginatedSemData.map(servico => (
                  <ServicoCard
                    key={servico.id}
                    servico={servico}
                    onEdit={handleEdit}
                    onDelete={(isAdmin || hasPermission('servicos_deletar')) ? handleDelete : undefined}
                    onStatusChange={handleStatusChange}
                    onShare={(s) => {
                      setServicoConcluido({ ...s, isConclusao: false });
                      setShowCompartilharModal(true);
                    }}
                    equipes={equipes}
                  />
                ))}
              </div>
              {totalPagesSemData > 1 && (
                <div className="flex items-center justify-center gap-2 px-4 py-3 border-t border-white/5">
                  <button
                    onClick={() => setCurrentPageSemData(p => Math.max(1, p - 1))}
                    disabled={currentPageSemData === 1}
                    className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-white/10 text-gray-300 hover:border-blue-500/50 hover:text-blue-300 disabled:opacity-40 disabled:cursor-not-allowed transition-colors bg-[#0f1a2b]"
                  >
                    Anterior
                  </button>
                  <span className="text-xs text-gray-400">
                    {currentPageSemData} / {totalPagesSemData}
                  </span>
                  <button
                    onClick={() => setCurrentPageSemData(p => Math.min(totalPagesSemData, p + 1))}
                    disabled={currentPageSemData === totalPagesSemData}
                    className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-white/10 text-gray-300 hover:border-blue-500/50 hover:text-blue-300 disabled:opacity-40 disabled:cursor-not-allowed transition-colors bg-[#0f1a2b]"
                  >
                    Próxima
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <ServicoForm
        open={showForm}
        onClose={() => {
          setShowForm(false);
          setEditingServico(null);
        }}
        onSave={handleSave}
        servico={editingServico}
        isLoading={createMutation.isPending || updateMutation.isPending}
        equipes={equipes}
        currentUserEquipeId={equipeIdUsuario}
        isAdmin={isAdmin}
      />

      <ReagendarModal
        open={showReagendarModal}
        onClose={() => {
          setShowReagendarModal(false);
          setServicoParaReagendar(null);
        }}
        onSave={handleReagendar}
        servico={servicoParaReagendar}
        isLoading={updateMutation.isPending}
      />

      <CompartilharModal
        open={showCompartilharModal}
        onClose={() => {
          setShowCompartilharModal(false);
          setServicoConcluido(null);
        }}
        servico={servicoConcluido}
        isConclusao={servicoConcluido?.isConclusao}
      />

      <ConclusaoModal
        open={showConclusaoModal}
        onClose={() => {
          // Nao permite fechar enquanto conclusao roda — evita "perder" o snapshot
          if (isConcluindo) return;
          setShowConclusaoModal(false);
          setServicoParaConcluir(null);
        }}
        onConfirm={handleConfirmarConclusao}
        servico={servicoParaConcluir}
        isLoading={isConcluindo || updateMutation.isPending}
      />

      <ConfirmDialog
        open={!!servicoParaDeletar}
        onClose={() => !isDeleting && setServicoParaDeletar(null)}
        onConfirm={confirmarDelete}
        title="Excluir serviço"
        description={servicoParaDeletar ? `Excluir serviço de ${servicoParaDeletar.cliente_nome}? Esta ação não pode ser desfeita.` : ''}
        confirmText="Excluir"
        variant="destructive"
        isLoading={isDeleting}
      />

      {/* Exclusão TOTAL (cascata) — prévia + confirmação extra quando há pagamentos */}
      <Dialog open={!!exclusaoTotal} onOpenChange={(o) => { if (!o && !exclusaoTotal?.executando) setExclusaoTotal(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-red-600">
              <Trash2 className="w-5 h-5" /> Exclusão TOTAL do serviço
            </DialogTitle>
          </DialogHeader>
          {exclusaoTotal && (
            <div className="space-y-3 py-1 text-sm">
              <div className="bg-gray-50 rounded-lg p-3 text-xs space-y-1">
                <div><strong>Cliente:</strong> {exclusaoTotal.servico.cliente_nome}</div>
                <div><strong>Serviço:</strong> {exclusaoTotal.servico.tipo_servico}</div>
                <div><strong>Valor:</strong> {fmtBRL(exclusaoTotal.servico.valor)}</div>
              </div>

              {!exclusaoTotal.resumo ? (
                <div className="flex items-center gap-2 text-gray-500 text-xs py-2">
                  <Loader2 className="w-4 h-4 animate-spin" /> Verificando o que será apagado…
                </div>
              ) : (() => {
                const c = exclusaoTotal.resumo.contagens || {};
                const v = exclusaoTotal.resumo.valores || {};
                const precisaConfirmarExtra = (v.valor_pago_cliente || 0) > 0 || v.tem_comissao_paga;
                return (
                  <>
                    <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800 space-y-1">
                      <p className="font-bold">Será apagado DEFINITIVAMENTE:</p>
                      <ul className="list-disc ml-4 space-y-0.5">
                        <li>O próprio serviço</li>
                        <li>{c.atendimentos || 0} registro(s) em Atendimentos / Histórico de Clientes</li>
                        <li>{c.pagamentosCliente || 0} cobrança(s) em Pagamentos dos Clientes</li>
                        <li>{c.lancamentos || 0} comissão(ões) de técnico ({fmtBRL(v.comissao_total)}) — o crédito será revertido</li>
                        {(c.notificacoes || 0) > 0 && <li>{c.notificacoes} notificação(ões)</li>}
                      </ul>
                    </div>

                    {precisaConfirmarExtra && (
                      <div className="rounded-lg border border-orange-300 bg-orange-50 p-3 text-xs text-orange-800 space-y-2">
                        <p className="font-bold">⚠ Atenção — há pagamentos envolvidos:</p>
                        {(v.valor_pago_cliente || 0) > 0 && (
                          <p>O cliente <strong>já pagou {fmtBRL(v.valor_pago_cliente)}</strong> deste serviço. Esse histórico de pagamento será apagado junto.</p>
                        )}
                        {v.tem_comissao_paga && (
                          <p>Há comissão deste serviço <strong>já marcada como paga</strong> ao técnico.</p>
                        )}
                        <label className="flex items-start gap-2 cursor-pointer font-semibold">
                          <input
                            type="checkbox"
                            checked={!!exclusaoTotal.confirmado}
                            onChange={(e) => setExclusaoTotal(prev => ({ ...prev, confirmado: e.target.checked }))}
                            className="mt-0.5"
                          />
                          Entendo e quero apagar mesmo assim
                        </label>
                      </div>
                    )}

                    <DialogFooter className="gap-2 pt-2">
                      <Button variant="outline" onClick={() => setExclusaoTotal(null)} disabled={exclusaoTotal.executando}>
                        Cancelar
                      </Button>
                      <Button
                        onClick={executarExclusaoTotal}
                        disabled={exclusaoTotal.executando || (precisaConfirmarExtra && !exclusaoTotal.confirmado)}
                        className="bg-red-600 hover:bg-red-700 text-white"
                      >
                        {exclusaoTotal.executando ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" />Excluindo…</> : '🗑 Excluir TUDO'}
                      </Button>
                    </DialogFooter>
                  </>
                );
              })()}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}