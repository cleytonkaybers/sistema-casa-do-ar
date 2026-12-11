import React, { useState } from 'react';
import { base44 } from '@/api/base44Client';
import { useAuth } from '@/lib/AuthContext';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Bell, X, CheckCircle2, Loader2, DollarSign } from 'lucide-react';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { filterAll } from '@/lib/utils/listAll';

export default function NotificationCenter() {
  const [open, setOpen] = useState(false);
  const { user: currentUser } = useAuth();
  const queryClient = useQueryClient();

  const { data: notificacoes = [], isLoading } = useQuery({
    queryKey: ['notificacoes', currentUser?.email],
    queryFn: () => {
      if (!currentUser?.email) return [];
      return base44.entities.Notificacao.filter({ usuario_email: currentUser.email }, '-created_date', 50);
    },
    enabled: !!currentUser?.email,
    refetchInterval: 30000
  });

  // Sem onError estas duas falhavam caladas: o usuario clicava, nada
  // acontecia e nada explicava por que.
  const markAsReadMutation = useMutation({
    mutationFn: (id) => base44.entities.Notificacao.update(id, { lida: true }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['notificacoes'] });
    },
    onError: (err) => {
      console.error('[notificacoes] falha ao marcar como lida:', err);
      toast.error('Não consegui marcar como lida. Tente de novo.');
    }
  });

  const deleteNotificationMutation = useMutation({
    mutationFn: (id) => base44.entities.Notificacao.delete(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['notificacoes'] });
    },
    onError: (err) => {
      console.error('[notificacoes] falha ao remover:', err);
      toast.error('Não consegui remover essa notificação. Tente de novo.');
    }
  });

  // "Limpar todas" apagava so o que estava carregado (a lista traz 50) e usava
  // Promise.all SEM tratar erro. Com milhares de notificacoes acumuladas:
  //
  //  1. apagava 50, as 50 seguintes entravam no lugar, e a tela parecia igual;
  //  2. se UMA exclusao falhasse, o Promise.all abortava, o onSuccess nao
  //     rodava, e nao havia onError — nada era recarregado e nada era avisado.
  //     O botao voltava ao normal como se nada tivesse acontecido.
  //
  // Agora: busca TODAS as do usuario (paginando), apaga em lotes pequenos e
  // em sequencia (50 exclusoes simultaneas convidam o servidor a recusar),
  // tolera falha individual com allSettled, mostra progresso e diz o que
  // aconteceu no fim.
  const [limpando, setLimpando] = useState(null);

  const limparTodas = async () => {
    if (!currentUser?.email || limpando) return;

    let todas = [];
    try {
      todas = await filterAll('Notificacao', { usuario_email: currentUser.email });
    } catch (err) {
      console.error('[notificacoes] falha ao listar para limpar:', err);
      toast.error('Não consegui carregar suas notificações agora. Tente de novo.');
      return;
    }

    if (todas.length === 0) {
      queryClient.invalidateQueries({ queryKey: ['notificacoes'] });
      return;
    }

    // A lista mostra 50; o total costuma ser MUITO maior. Avisa antes, para
    // o numero nao ser surpresa e para ele saber que vai demorar.
    if (todas.length > 50) {
      const segue = window.confirm(
        `Limpar ${todas.length} notificações suas?\n\n` +
        `A lista mostra só as 50 mais recentes, mas existem ${todas.length} no total.\n` +
        `Isso pode levar alguns minutos. Não feche a página durante a limpeza.`
      );
      if (!segue) return;
    }

    setLimpando({ feitas: 0, total: todas.length });
    let ok = 0;
    let falhas = 0;
    const LOTE = 10;
    for (let i = 0; i < todas.length; i += LOTE) {
      const lote = todas.slice(i, i + LOTE);
      const r = await Promise.allSettled(
        lote.map((n) => base44.entities.Notificacao.delete(n.id))
      );
      ok += r.filter((x) => x.status === 'fulfilled').length;
      falhas += r.filter((x) => x.status === 'rejected').length;
      setLimpando({ feitas: ok + falhas, total: todas.length });
    }

    setLimpando(null);
    // Recarrega SEMPRE, com ou sem falha: antes, um erro deixava a tela
    // mostrando o que ja tinha sido apagado.
    queryClient.invalidateQueries({ queryKey: ['notificacoes'] });
    if (falhas === 0) {
      toast.success(`${ok} notificação(ões) limpa(s).`);
    } else {
      toast.error(
        `${ok} limpa(s), ${falhas} não deram certo. Clique em "Limpar todas" ` +
        `de novo para tentar o que sobrou.`,
        { duration: 10000 }
      );
    }
  };

  const notificacoesNaoLidas = notificacoes.filter((n) => !n.lida);

  const handleMarkAsRead = (id) => {
    markAsReadMutation.mutate(id);
  };

  const handleDelete = (id) => {
    deleteNotificationMutation.mutate(id);
  };

  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)} className="text-slate-50 p-2 rounded-lg relative hover:bg-purple-700/30 transition-colors">


        <Bell className="w-5 h-5 text-purple-300" />
        {notificacoesNaoLidas.length > 0 &&
        <span className="absolute top-1 right-1 w-2 h-2 bg-red-500 rounded-full" />
        }
      </button>

      {open &&
      <div className="fixed right-4 top-16 w-96 bg-white rounded-xl shadow-2xl border border-gray-200 z-[60] max-h-96 overflow-y-auto">
          <div className="sticky top-0 bg-gradient-to-r from-purple-500 to-pink-500 px-4 py-3 flex items-center justify-between">
            <h3 className="text-white font-bold">Notificações</h3>
            <div className="flex items-center gap-2">
              {notificacoes.length > 0 && (
                <button
                  onClick={limparTodas}
                  disabled={!!limpando}
                  className="text-xs text-white/80 hover:text-white font-medium px-2 py-1 rounded-md hover:bg-white/20 transition-colors disabled:opacity-50"
                >
                  {limpando
                    ? `Limpando ${limpando.feitas}/${limpando.total}...`
                    : 'Limpar todas'}
                </button>
              )}
              <button
                onClick={() => setOpen(false)}
                className="p-1 hover:bg-white/20 rounded-lg transition-colors">
                <X className="w-4 h-4 text-white" />
              </button>
            </div>
          </div>

          {isLoading ?
        <div className="flex justify-center items-center py-8">
              <Loader2 className="w-5 h-5 animate-spin text-purple-500" />
            </div> :
        notificacoes.length === 0 ?
        <div className="p-6 text-center text-gray-500">
              <p>Sem notificações no momento</p>
            </div> :

        <div className="divide-y divide-gray-200">
              {notificacoes.map((notif) =>
          <div
            key={notif.id}
            className={cn(
              "p-4 hover:bg-gray-50 transition-colors",
              !notif.lida && notif.tipo === 'pagamento_agendado' ? 'bg-orange-50' : !notif.lida ? 'bg-blue-50' : ''
            )}>

                  <div className="flex items-start justify-between gap-3 mb-2">
                    {notif.tipo === 'pagamento_agendado' && (
                      <div className="w-7 h-7 rounded-full bg-orange-100 flex items-center justify-center flex-shrink-0 mt-0.5">
                        <DollarSign className="w-4 h-4 text-orange-600" />
                      </div>
                    )}
                    <div className="flex-1">
                      <p className={`font-semibold text-sm ${notif.tipo === 'pagamento_agendado' ? 'text-orange-800' : 'text-gray-900'}`}>{notif.titulo}</p>
                      <p className="text-gray-600 text-xs mt-1">{notif.mensagem}</p>
                      {notif.cliente_nome &&
                <p className="text-gray-500 text-xs mt-2">Cliente: {notif.cliente_nome}</p>
                }
                    </div>
                    {!notif.lida &&
              <div className={`w-2 h-2 rounded-full mt-1 ${notif.tipo === 'pagamento_agendado' ? 'bg-orange-500' : 'bg-blue-500'}`} />
              }
                  </div>

                  <div className="flex items-center gap-2 mt-3">
                    {!notif.lida &&
              <button
                onClick={() => handleMarkAsRead(notif.id)}
                className="text-xs text-blue-600 hover:text-blue-700 flex items-center gap-1">

                        <CheckCircle2 className="w-3 h-3" />
                        Marcar como lida
                      </button>
              }
                    <button
                onClick={() => handleDelete(notif.id)}
                className="text-xs text-gray-500 hover:text-red-600 ml-auto">

                      Remover
                    </button>
                  </div>
                </div>
          )}
            </div>
        }
        </div>
      }
    </div>);

}