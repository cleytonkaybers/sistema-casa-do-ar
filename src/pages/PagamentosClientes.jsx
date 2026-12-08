import { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useDebounce } from '@/hooks/useDebounce';
import TipoServicoDisplay from '@/components/TipoServicoDisplay';
import { formatTipoServicoCompact } from '@/utils';
import { base44 } from '@/api/base44Client';
import { listAll, filterAll } from '@/lib/utils/listAll';
import { filtrarTecnicosAtivos } from '@/lib/utils/tecnicosFinanceiro';
import { useAuth } from '@/lib/AuthContext';
import { exportarExcel } from '@/lib/excelUtils';
import TechnicianAccessBlock from '@/components/TechnicianAccessBlock';
import jsPDF from 'jspdf';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import RelatorioClientesPagamentoModal from '@/components/financeiro/RelatorioClientesPagamentoModal';
import BotaoGerarRelatorioCobranca from '@/components/financeiro/BotaoGerarRelatorioCobranca';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { toast } from 'sonner';
import { format, startOfWeek, endOfWeek, startOfMonth, endOfMonth, isWithinInterval, parseISO, isAfter, subMonths, differenceInDays } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { parseHistoricoData, toLocalDateSafe } from '@/lib/dateUtils';
import { isApenasTiposIgnorados } from '@/lib/utils/tipoServico';
import { detectarComissoesFaltantes, lancarComissaoDoServico } from '@/lib/comissoesFaltantes';
import { isValorPlaceholder, grupoTemPlaceholder } from '@/lib/placeholderPreco';
import { matchClienteSearch, chaveIdentidadeCliente } from '@/lib/utils/buscaCliente';
import CompromissoClientePDF from '@/components/financeiro/CompromissoClientePDF';
import ConfirmDialog from '@/components/ConfirmDialog';
import DespesasView from '@/components/financeiro/DespesasView';
import {
  Search, CheckCircle2, AlertCircle, Calendar,
  MessageCircle, Filter, X, Tag,
  Clock, History, Trash2, Eye, Check, FileDown, AlertTriangle, RotateCcw, Archive, ArchiveRestore,
  Receipt, DollarSign
} from 'lucide-react';

// As rotinas de manutencao automatica (arquivar antigos, restaurar enganos,
// quitar centavos) nao precisam rodar toda vez que a tela abre: elas varrem a
// tabela inteira e gravam de um em um, deixando a abertura lenta. Passam a
// rodar no maximo 1x a cada 12h por navegador.
const INTERVALO_MANUTENCAO_MS = 12 * 60 * 60 * 1000;
function podeRodarManutencao(chave) {
  try {
    const k = 'pag_manutencao_' + chave;
    const ultimo = Number(localStorage.getItem(k) || 0);
    if (Date.now() - ultimo < INTERVALO_MANUTENCAO_MS) return false;
    localStorage.setItem(k, String(Date.now()));
    return true;
  } catch {
    return true; // sem localStorage: mantem o comportamento antigo
  }
}

const formatCurrency = (v) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(v || 0);
const formatPhone = (p) => {
  if (!p) return '';
  const c = p.replace(/\D/g, '');
  if (c.length === 11) return `(${c.slice(0,2)}) ${c.slice(2,7)}-${c.slice(7)}`;
  return p;
};
const getWhatsApp = (phone) => {
  if (!phone) return '#';
  const n = phone.replace(/\D/g, '');
  return `https://wa.me/55${n}`;
};
const calcularSaldo = (total, pago) => (total || 0) - (pago || 0);

async function gerarPDFCobranca(pag) {
  const { addBannerToDoc, getBannerUrl } = await import('@/lib/pdfBanner');
  const bannerUrl = await getBannerUrl();

  const records = pag._records || [pag];

  // Agrupa por tipo de serviço contando quantidade e somando valores
  const servicosMap = {};
  records.forEach(r => {
    const tipos = (r.tipo_servico || '').split('+').map(s => s.trim()).filter(Boolean);
    const valorPorTipo = tipos.length > 0 ? (r.valor_total || 0) / tipos.length : 0;
    tipos.forEach(tipo => {
      if (!servicosMap[tipo]) servicosMap[tipo] = { tipo, qtd: 0, valorUnit: valorPorTipo, totalValor: 0 };
      servicosMap[tipo].qtd += 1;
      servicosMap[tipo].totalValor += valorPorTipo;
    });
  });
  const servicos = Object.values(servicosMap);
  const totalGeral = servicos.reduce((s, sv) => s + sv.totalValor, 0);
  const totalPago = records.reduce((s, r) => s + (r.valor_pago || 0), 0);
  const saldo = totalGeral - totalPago;

  const doc = new jsPDF();
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();

  // Banner ou cabeçalho colorido
  let y = await addBannerToDoc(doc, bannerUrl);
  if (!bannerUrl) {
    doc.setFillColor(30, 58, 138);
    doc.rect(0, 0, pageWidth, 35, 'F');
    doc.setFontSize(18); doc.setTextColor(255, 255, 255); doc.setFont(undefined, 'bold');
    doc.text('Casa do Ar Climatização', 15, 16);
    doc.setFontSize(10); doc.setFont(undefined, 'normal');
    doc.text('Comprovante de Serviços Realizados', 15, 26);
    doc.setTextColor(180, 200, 255); doc.setFontSize(9);
    doc.text(`Emitido em: ${format(new Date(), 'dd/MM/yyyy HH:mm', { locale: ptBR })}`, pageWidth - 15, 26, { align: 'right' });
    y = 44;
  } else {
    // Subtítulo após banner
    doc.setFontSize(13); doc.setTextColor(30, 58, 138); doc.setFont(undefined, 'bold');
    doc.text('Comprovante de Serviços Realizados', 15, y);
    doc.setFontSize(9); doc.setTextColor(100, 100, 100); doc.setFont(undefined, 'normal');
    doc.text(`Emitido em: ${format(new Date(), 'dd/MM/yyyy HH:mm', { locale: ptBR })}`, pageWidth - 15, y, { align: 'right' });
    y += 10;
  }

  // Cliente
  doc.setTextColor(0, 0, 0); doc.setFontSize(13); doc.setFont(undefined, 'bold');
  doc.text(`Cliente: ${pag.cliente_nome}`, 15, y);
  y += 8;
  if (pag.telefone) {
    doc.setFontSize(10); doc.setFont(undefined, 'normal'); doc.setTextColor(100, 100, 100);
    doc.text(`Telefone: ${pag.telefone}`, 15, y);
    y += 8;
  }
  y += 4;

  // Tabela de serviços
  const col = { qtd: 15, servico: 35, unit: 130, total: 165 };
  const rowH = 10;

  // Cabeçalho tabela
  doc.setFillColor(240, 244, 248);
  doc.rect(15, y - 6, pageWidth - 30, rowH, 'F');
  doc.setFontSize(9); doc.setFont(undefined, 'bold'); doc.setTextColor(30, 58, 138);
  doc.text('Qtd', col.qtd, y);
  doc.text('Descrição do Serviço', col.servico, y);
  doc.text('Valor Unit.', col.unit, y);
  doc.text('Total', col.total, y);
  y += rowH;

  // Linhas
  doc.setFont(undefined, 'normal'); doc.setTextColor(0, 0, 0);
  servicos.forEach((sv, idx) => {
    if (idx % 2 === 0) {
      doc.setFillColor(250, 252, 255);
      doc.rect(15, y - 6, pageWidth - 30, rowH, 'F');
    }
    doc.setFontSize(9);
    doc.text(`${sv.qtd}x`, col.qtd, y);
    const linhasServico = doc.splitTextToSize(sv.tipo, 88);
    doc.text(linhasServico, col.servico, y);
    doc.text(`R$ ${sv.valorUnit.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`, col.unit, y);
    doc.text(`R$ ${sv.totalValor.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`, col.total, y);
    y += rowH * (linhasServico.length > 1 ? linhasServico.length : 1);
  });

  // Linha divisora
  doc.setDrawColor(200, 200, 200);
  doc.line(15, y, pageWidth - 15, y);
  y += 8;

  // Totais
  doc.setFontSize(10); doc.setFont(undefined, 'bold'); doc.setTextColor(0, 0, 0);
  doc.text('Total dos Serviços:', col.unit - 30, y);
  doc.text(`R$ ${totalGeral.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`, col.total, y);
  y += 8;

  if (totalPago > 0) {
    doc.setTextColor(22, 163, 74);
    doc.text('Valor Pago:', col.unit - 30, y);
    doc.text(`R$ ${totalPago.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`, col.total, y);
    y += 8;
  }

  if (saldo > 0.01) {
    doc.setFillColor(254, 242, 242);
    doc.rect(15, y - 6, pageWidth - 30, 12, 'F');
    doc.setTextColor(185, 28, 28); doc.setFontSize(12);
    doc.text('SALDO A PAGAR:', col.unit - 30, y + 2);
    doc.text(`R$ ${saldo.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`, col.total, y + 2);
  } else {
    doc.setFillColor(240, 253, 244);
    doc.rect(15, y - 6, pageWidth - 30, 12, 'F');
    doc.setTextColor(22, 163, 74); doc.setFontSize(12);
    doc.text('SERVIÇOS QUITADOS', 15, y + 2);
  }

  // Rodapé
  doc.setFontSize(8); doc.setTextColor(150, 150, 150); doc.setFont(undefined, 'normal');
  doc.text('Obrigado pela preferência! Em caso de dúvidas, entre em contato conosco.', 15, pageH - 10);

  doc.save(`Cobranca_${pag.cliente_nome.replace(/\s+/g, '_')}_${format(new Date(), 'dd-MM-yyyy')}.pdf`);
}

// Conta ocorrências de cada serviço e retorna string com multiplicadores
function resumirServicos(records) {
  const counts = {};
  records.forEach(r => {
    const tipos = (r.tipo_servico || '').split('+').map(s => s.trim()).filter(Boolean);
    tipos.forEach(t => { counts[t] = (counts[t] || 0) + 1; });
  });
  return Object.entries(counts)
    .map(([tipo, qtd]) => qtd > 1 ? `${tipo} x${qtd}` : tipo)
    .join(' + ');
}

// Agrupa pagamentos do mesmo cliente (toda a semana = uma linha)
function groupPagamentos(lista) {
  const groups = {};
  lista.forEach(p => {
    const key = chaveIdentidadeCliente(p.cliente_nome, p.telefone);
    if (!groups[key]) {
      groups[key] = { ...p, _records: p._records || [p] };
    } else {
      const novoRecords = p._records || [p];
      groups[key]._records = [...(groups[key]._records || [groups[key]]), ...novoRecords];
    }
  });
  return Object.values(groups).map(g => {
    // Dedup em 2 niveis:
    // 1) Por ID do PagamentoCliente — remove o MESMO registro duplicado na lista
    // 2) Por chave composta tipo+data (dia) — remove PagamentosCliente diferentes
    //    que representam o mesmo evento real (ex: registro "fantasma" gerado por
    //    race antigo no sync). Permite multiplos atendimentos do mesmo Servico
    //    em datas diferentes — apenas colapsa duplicatas dentro do MESMO DIA.
    //    Em caso de conflito, mantem o de maior valor_total OU o mais recente.
    const porId = new Map();
    g._records.forEach(r => {
      if (!r.id) return;
      if (!porId.has(r.id)) porId.set(r.id, r);
    });
    const unicos = [...porId.values()];

    const porChave = new Map();
    unicos.forEach(r => {
      const tipo = (r.tipo_servico || '').trim().toLowerCase();
      const dataRef = (r.data_conclusao || r.created_date || '').slice(0, 10);
      // Chave de identidade do EVENTO real.
      //
      // Antes era tipo+dia, e isso APAGAVA cobranca de verdade: dois servicos
      // iguais para o mesmo cliente no mesmo dia (duas instalacoes de 12k no
      // mesmo endereco, por exemplo) viravam um so, e o segundo nunca era
      // cobrado. Dinheiro perdido em silencio.
      //
      // Servicos diferentes tem servico_id diferente, entao a chave passa a
      // ser o servico (+ dia, porque o mesmo Servico pode ser atendido em dias
      // diferentes e cada atendimento e uma cobranca). Duplicata fantasma do
      // MESMO servico no MESMO dia continua colapsando, que e o caso que essa
      // deduplicacao existe para resolver.
      //
      // Registro antigo sem servico_id nem atendimento_id nao da para
      // distinguir: continua caindo na regra velha de tipo+dia.
      const chave = r.servico_id
        ? `servico:${r.servico_id}|${dataRef}`
        : r.atendimento_id
          ? `atendimento:${r.atendimento_id}`
          : `legado:${tipo}|${dataRef}`;
      const existente = porChave.get(chave);
      if (!existente) {
        porChave.set(chave, r);
        return;
      }
      // 1o criterio: QUEM TEM PAGAMENTO GANHA.
      //
      // Quando o mesmo servico tem registro duplicado e um deles ja foi pago,
      // escolher pelo valor/data podia descartar justamente o registro PAGO e
      // manter o zerado. Resultado: divida quitada voltava a aparecer como
      // pendente no card, e o modal de pagamento — que lia outro conjunto de
      // registros — mostrava saldo R$ 0,00 e nao deixava fazer nada. Pior
      // ainda, o cliente corria o risco de ser cobrado de novo.
      const pagoR = r.valor_pago || 0;
      const pagoE = existente.valor_pago || 0;
      if (pagoR > pagoE) { porChave.set(chave, r); return; }
      if (pagoR < pagoE) return;
      // 2o criterio: mantem o de maior valor_total — prefere registro
      // precificado a placeholder.
      const valR = r.valor_total || 0;
      const valE = existente.valor_total || 0;
      if (valR > valE) { porChave.set(chave, r); return; }
      if (valR < valE) return;
      // 3o criterio: versao editada por ultimo.
      const dtR = new Date(r.updated_date || r.created_date || 0).getTime();
      const dtE = new Date(existente.updated_date || existente.created_date || 0).getTime();
      if (dtR > dtE) porChave.set(chave, r);
    });
    const recordsDedup = [...porChave.values()];
    const valorTotal = recordsDedup.reduce((s, r) => s + (r.valor_total || 0), 0);
    const valorPago = recordsDedup.reduce((s, r) => s + (r.valor_pago || 0), 0);
    const saldo = valorTotal - valorPago;
    // REGRA: "pago" EXIGE pagamento real. Sem nenhum pagamento (valorPago <= 0)
    // o status nunca é 'pago' — isso evita que serviço sem preço (saldo 0) ou
    // recém-precificado seja marcado como quitado sem ninguém ter pago.
    // Com pagamento: saldo pequeno (tolerância R$5 p/ arredondamento) = pago, senão parcial.
    const status = valorPago <= 0
      ? 'pendente'
      : (saldo <= 5.0 ? 'pago' : 'parcial');
    // Mescla historico_pagamentos dos records deduplicados
    const historicoMesclado = recordsDedup.flatMap(r => r.historico_pagamentos || []);
    return {
      ...g,
      _records: recordsDedup,
      valor_total: valorTotal,
      valor_pago: valorPago,
      status,
      historico_pagamentos: historicoMesclado,
      _tipoResumido: resumirServicos(recordsDedup),
    };
  });
}

// Pré-preenche os preços UNITÁRIOS por tipo a partir dos registros já salvos,
// para que serviços JÁ PRECIFICADOS mostrem o valor salvo ao reabrir o modal.
// Preço unitário = valor_total do registro / nº de componentes. Prefere registro
// "puro" (todos os componentes iguais ao tipo) para precisão; se o tipo só
// aparece em registro MISTO (composto), usa a média (valor_total / nº comp) —
// assim compostos já precificados também aparecem com preço (antes ficavam 0,00).
function prefillPrecosPorTipo(records, servicosGrupos, fonte) {
  const base = (fonte && fonte.length > 0) ? fonte : records;
  const compor = (r) => (r.tipo_servico || '').split('+').map(s => s.trim()).filter(Boolean);
  const inicial = {};
  servicosGrupos.forEach(({ tipo }) => {
    let rec = base.find(r => {
      const c = compor(r);
      return c.length > 0 && c.every(t => t === tipo) && (r.valor_total || 0) > 1;
    });
    if (!rec) rec = base.find(r => compor(r).includes(tipo) && (r.valor_total || 0) > 1);
    if (rec) {
      const n = compor(rec).length || 1;
      inicial[tipo] = Number((rec.valor_total || 0) / n).toFixed(2).replace('.', ',');
    } else {
      inicial[tipo] = '';
    }
  });
  return inicial;
}

// Modal exclusivo para DEFINIR PREÇOS
function DefinirPrecoModal({ open, onClose, pagamento, pagamentosAtuais = [], onSave }) {
  const [precosGrupo, setPrecosGrupo] = useState({});
  const [loading, setLoading] = useState(false);

  // Agrupa por TIPO (divide o tipo_servico por "+") com QUANTIDADE.
  // Ex: serviço "Limpeza 12k + Limpeza 12k" => 1 linha "2x Limpeza 12k".
  // Tipos diferentes ficam em linhas separadas, cada um com seu quantitativo.
  const servicosGrupos = useMemo(() => {
    if (!pagamento) return [];
    const records = (pagamento._records && pagamento._records.length > 0)
      ? pagamento._records
      : [pagamento];
    // Junto da quantidade, guarda a data de cada unidade. O card junta as
    // dividas antigas do mesmo cliente com os servicos da semana, entao uma
    // quantidade "a mais" pode ser um servico de outro dia — ou uma cobranca
    // duplicada. Sem mostrar a data nao da pra saber qual dos dois e.
    const counts = {};
    const somar = (tipo, dataRef) => {
      if (!counts[tipo]) counts[tipo] = { qtd: 0, datas: {} };
      counts[tipo].qtd += 1;
      const chave = dataRef || 'sem data';
      counts[tipo].datas[chave] = (counts[tipo].datas[chave] || 0) + 1;
    };
    records.forEach(r => {
      const dataRef = (r.data_conclusao || r.created_date || '').slice(0, 10);
      const tipos = (r.tipo_servico || '').split('+').map(s => s.trim()).filter(Boolean);
      tipos.forEach(t => somar(t, dataRef));
    });
    // Fallback: tipo_servico vazio -> 1 entrada pra permitir precificar.
    if (Object.keys(counts).length === 0) {
      const tipoBruto = (pagamento.tipo_servico || '').trim() || 'Servico';
      const dataRef = (pagamento.data_conclusao || pagamento.created_date || '').slice(0, 10);
      for (let i = 0; i < Math.max(1, records.length); i++) somar(tipoBruto, dataRef);
    }
    return Object.entries(counts).map(([tipo, info]) => ({
      tipo,
      qtd: info.qtd,
      porData: Object.entries(info.datas)
        .sort((a, b) => String(b[0]).localeCompare(String(a[0])))
        .map(([data, qtd]) => ({ data, qtd })),
    }));
  }, [pagamento]);

  useEffect(() => {
    if (!open || !pagamento) return;
    const records = pagamento._records || [pagamento];
    setPrecosGrupo(prefillPrecosPorTipo(records, servicosGrupos));
  }, [open, pagamento?.id, servicosGrupos]);

  const handleSave = async () => {
    if (Object.values(precosGrupo).every(v => !parseFloat((v || '').replace(',', '.')))) {
      return toast.error('Defina ao menos um preço');
    }
    setLoading(true);
    await onSave(pagamento, precosGrupo);
    setLoading(false);
    onClose();
  };

  const inputRefs = useRef([]);
  const handleKeyDown = (e, idx) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const next = inputRefs.current[idx + 1];
      if (next) next.focus();
      else handleSave();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-md w-[95vw] max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle className="flex items-center gap-2"><Tag className="w-5 h-5 text-blue-600" /> Definir Preços — {pagamento?.cliente_nome}</DialogTitle></DialogHeader>
        <div className="space-y-3 py-2">
          <p className="text-xs text-gray-500 uppercase font-bold tracking-wider">Preço unitário • pressione Enter para avançar</p>
          {servicosGrupos.map((g, idx) => {
            const preco = precosGrupo[g.tipo] || '';
            const precoNum = parseFloat(preco.replace(',', '.')) || 0;
            const totalLinha = precoNum * g.qtd;
            return (
              <div key={g.tipo} className="bg-gray-50 border border-gray-200 rounded-lg px-3 py-2.5 space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className="w-6 h-6 rounded-full bg-blue-600 text-white text-xs font-bold flex items-center justify-center flex-shrink-0">{g.qtd}</span>
                  <span className="flex-1 text-sm text-gray-700 font-medium">{g.tipo}</span>
                  <span className="text-xs text-gray-400">R$</span>
                  <Input
                    ref={el => { inputRefs.current[idx] = el; }}
                    placeholder="0,00"
                    value={preco}
                    onChange={e => setPrecosGrupo(prev => ({ ...prev, [g.tipo]: e.target.value }))}
                    onKeyDown={e => handleKeyDown(e, idx)}
                    className={`w-28 h-9 text-sm text-right font-semibold ${precoNum === 0 ? 'border-amber-300 bg-amber-50' : 'border-green-300 bg-green-50'}`}
                    autoFocus={idx === 0}
                  />
                </div>
                <div className="flex justify-between text-xs text-gray-500">
                  {precoNum > 0
                    ? <><span>{g.qtd} × {formatCurrency(precoNum)}</span><span className="font-semibold text-gray-700">= {formatCurrency(totalLinha)}</span></>
                    : <span className="text-amber-500">Digite o valor unitário e pressione Enter</span>
                  }
                </div>
                {g.porData && g.porData.length > 1 && (
                  <div className="text-[11px] text-amber-600 flex items-start gap-1">
                    <span className="flex-shrink-0">📅</span>
                    <span>
                      Vem de mais de um dia:{' '}
                      {g.porData.map(d => `${d.qtd}× em ${
                        d.data && d.data !== 'sem data'
                          ? format(new Date(`${d.data}T12:00:00`), 'dd/MM')
                          : 'data não informada'
                      }`).join(' · ')}
                    </span>
                  </div>
                )}
              </div>
            );
          })}
          {servicosGrupos.length > 0 && (() => {
            const totalGeral = servicosGrupos.reduce((s, g) => {
              const p = parseFloat((precosGrupo[g.tipo] || '').replace(',', '.')) || 0;
              return s + p * g.qtd;
            }, 0);
            return (
              <div className="flex items-center justify-between bg-blue-50 border border-blue-200 rounded-lg px-4 py-2.5 mt-1">
                <span className="text-sm font-bold text-blue-800">Total Geral</span>
                <span className={`text-base font-bold ${totalGeral > 0 ? 'text-blue-700' : 'text-amber-500'}`}>
                  {totalGeral > 0 ? formatCurrency(totalGeral) : 'A definir'}
                </span>
              </div>
            );
          })()}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancelar</Button>
          <Button onClick={handleSave} disabled={loading} className="bg-blue-600 hover:bg-blue-700 text-white">
            {loading ? 'Salvando...' : '💾 Salvar Preços'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Modal exclusivo para REGISTRAR PAGAMENTO
function PagamentoModal({ open, onClose, pagamento, onSave, pagamentosAtuais = [], syncKey = 0, tecnicos = [] }) {
  const [obs, setObs] = useState('');
  const [metodoPagamento, setMetodoPagamento] = useState('');
  const [loading, setLoading] = useState(false);
  const [parcelas, setParcelas] = useState([]);
  const [novaData, setNovaData] = useState('');
  const [novoValorParcela, setNovoValorParcela] = useState('');
  const [valorRegistrar, setValorRegistrar] = useState('');
  const [desconto, setDesconto] = useState('');
  // Divisao do pagamento entre tecnicos (fracionamento). Cada entrada:
  // {tecnico_id, valor}. Vazio = ADM caixa recebe tudo.
  const [divisoesTecnicos, setDivisoesTecnicos] = useState([]);
  const [dataPagamentoAgendado, setDataPagamentoAgendado] = useState('');
  // Preços salvos (somente leitura neste modal)
  const [precosGrupo, setPrecosGrupo] = useState({});

  // Agrupa por TIPO (divide por "+") com quantidade — consistente com Definir Preços.
  const servicosGrupos = useMemo(() => {
    const records = pagamento?._records || (pagamento ? [pagamento] : []);
    const counts = {};
    records.forEach(r => {
      const tipos = (r.tipo_servico || '').split('+').map(s => s.trim()).filter(Boolean);
      tipos.forEach(t => { counts[t] = (counts[t] || 0) + 1; });
    });
    return Object.entries(counts).map(([tipo, qtd]) => ({ tipo, qtd }));
  }, [pagamento]);

  // Reset dos campos DIGITADOS: apenas quando o modal abre ou muda de cliente.
  // NÃO pode depender de pagamentosAtuais — a página tem sync automático que
  // recarrega a lista em segundo plano, e cada recarga disparava este efeito
  // apagando o valor que o usuário estava digitando ("o preço some sozinho").
  useEffect(() => {
    if (!open) return;
    setObs('');
    setMetodoPagamento('');
    setParcelas([]);
    setNovaData('');
    setNovoValorParcela('');
    setValorRegistrar('');
    setDesconto('');
    setDivisoesTecnicos([]);
  }, [open, pagamento]);

  // Preços salvos (somente leitura): estes PODEM acompanhar os dados frescos,
  // pois não tocam nos campos digitados pelo usuário.
  useEffect(() => {
    if (!open) return;
    // Busca preços dos records mais frescos
    const records = pagamento?._records || (pagamento ? [pagamento] : []);
    const idsAtend = new Set(records.map(r => r.atendimento_id || r.id).filter(Boolean));
    const frescos = pagamentosAtuais.filter(p => idsAtend.has(p.atendimento_id) || idsAtend.has(p.id));
    const fonte = frescos.length > 0 ? frescos : records;

    // Preenche o preço unitário por tipo a partir do que já foi salvo (puro ou misto).
    setPrecosGrupo(prefillPrecosPorTipo(records, servicosGrupos, fonte));
  }, [open, pagamento, pagamentosAtuais, syncKey, servicosGrupos]);

  // Registros frescos (mesmo critério do prefill) para ler o valor_total salvo
  // direto — fonte da verdade. Evita depender só da reconstrução por tipo.
  // Uma versao fresca PARA CADA registro do card — nunca mais nem menos.
  //
  // Antes isto montava um conjunto de ids misturando id e atendimento_id e
  // varria a tabela inteira atras de qualquer coisa que casasse. Com registro
  // duplicado, o modal acabava somando registros que o card nao estava
  // mostrando: o total vinha do card e o pago vinha desse conjunto maior, e os
  // dois numeros se contradiziam (card "Pendente R$ 250,00", modal "Pago
  // R$ 250,00 / Saldo R$ 0,00" com o botao de confirmar travado).
  const recordsFrescos = useMemo(() => {
    const base = pagamento?._records || (pagamento ? [pagamento] : []);
    const porId = new Map();
    const porAtendimento = new Map();
    pagamentosAtuais.forEach(p => {
      if (p.id) porId.set(p.id, p);
      if (p.atendimento_id && !porAtendimento.has(p.atendimento_id)) porAtendimento.set(p.atendimento_id, p);
    });
    return base.map(r => (
      (r.id && porId.get(r.id))
      || (r.atendimento_id && porAtendimento.get(r.atendimento_id))
      || r
    ));
  }, [pagamento, pagamentosAtuais]);

  // Total reconstruído pelo preço unitário por tipo (reflete preços por tipo).
  const totalReconstruido = servicosGrupos.reduce((s, g) => {
    const preco = parseFloat((precosGrupo[g.tipo] || '').replace(',', '.')) || 0;
    return s + preco * g.qtd;
  }, 0);
  // Total salvo direto nos registros (soma de valor_total). Fallback quando a
  // reconstrução por tipo falha (ex.: tipo_servico vazio/sem match) — antes
  // isso fazia o modal exibir "A definir" mesmo com o preço já salvo.
  const totalSalvo = recordsFrescos.reduce((s, r) => s + (r.valor_total || 0), 0);
  const totalDefinido = totalReconstruido > 0 ? totalReconstruido : totalSalvo;

  const totalPago = recordsFrescos.reduce((s, r) => s + (r.valor_pago || 0), 0);
  const saldo = totalDefinido - totalPago;
  const descontoNum = Math.max(0, parseFloat((desconto || '').replace(',', '.')) || 0);
  // Desconto nao pode ser maior que o saldo
  const descontoEfetivo = Math.min(descontoNum, Math.max(0, saldo));
  const saldoComDesconto = Math.max(0, saldo - descontoEfetivo);
  const valorAtualNum = parseFloat((valorRegistrar || '').replace(',', '.')) || 0;
  // Preços considerados definidos se a reconstrução por tipo está completa OU
  // se há total salvo (valor_total) — assim o pagamento não fica bloqueado
  // quando o preço existe mas a reconstrução por tipo não casou.
  const todosPrecosDefinidos = totalReconstruido > 0
    ? servicosGrupos.every(g => parseFloat((precosGrupo[g.tipo] || '').replace(',', '.')) > 0)
    : totalSalvo > 0;

  // Auto-ajuste: quando o usuario adiciona/altera o desconto e o valor digitado
  // passa do saldo com desconto, ajusta o valor para nao bloquear a confirmacao.
  // Caso comum: usuario clica "Preencher total" antes de colocar o desconto.
  useEffect(() => {
    if (!open) return;
    if (valorAtualNum > saldoComDesconto + 0.01) {
      setValorRegistrar(saldoComDesconto > 0.01 ? saldoComDesconto.toFixed(2).replace('.', ',') : '');
    }
   
  }, [descontoEfetivo]);

  const isValidDate = (dateStr) => {
    try {
      const date = new Date(dateStr + 'T12:00:00');
      return !isNaN(date.getTime());
    } catch {
      return false;
    }
  };

  const handleSave = async () => {
    if (!todosPrecosDefinidos) return toast.error('Preços não definidos. Use o botão 🏷️ Preços primeiro.');
    if (dataPagamentoAgendado && !isValidDate(dataPagamentoAgendado)) return toast.error('Data inválida');
    const v = parseFloat((valorRegistrar || '').replace(',', '.')) || 0;
    // Aceita valor zero APENAS se houver desconto (cobre caso de quitar so com desconto)
    if (v <= 0 && descontoEfetivo <= 0) return toast.error('Informe um valor ou desconto');
    if (v + descontoEfetivo > saldo + 0.01) {
      return toast.error(`Pagamento (${formatCurrency(v)}) + desconto (${formatCurrency(descontoEfetivo)}) excede o saldo (${formatCurrency(saldo)})`);
    }
    // Validacao das divisoes entre tecnicos
    const divisoesValidas = (divisoesTecnicos || []).filter(d => d.tecnico_id && parseFloat((d.valor || '').replace?.(',', '.') || d.valor) > 0);
    const somaDivisoes = divisoesValidas.reduce((s, d) => s + (parseFloat((d.valor || '').replace?.(',', '.') || d.valor) || 0), 0);
    if (somaDivisoes > v + 0.01) {
      return toast.error(`Divisão entre técnicos (${formatCurrency(somaDivisoes)}) excede o valor a registrar (${formatCurrency(v)}).`);
    }
    // Verifica tecnicos duplicados na divisao
    const tecnicosUnicos = new Set(divisoesValidas.map(d => d.tecnico_id));
    if (tecnicosUnicos.size !== divisoesValidas.length) {
      return toast.error('Cada técnico só pode aparecer uma vez na divisão.');
    }
    setLoading(true);
    const obsCompleta = [metodoPagamento, obs].filter(Boolean).join(' | ');
    // Normaliza divisoes para passar como [{tecnico_id, valor:number}]
    const divisoesNormalizadas = divisoesValidas.map(d => ({
      tecnico_id: d.tecnico_id,
      valor: parseFloat((d.valor || '').replace?.(',', '.') || d.valor) || 0,
    }));
    await onSave(pagamento, v, obsCompleta, parcelas, precosGrupo, dataPagamentoAgendado, descontoEfetivo, divisoesNormalizadas, metodoPagamento);
    setLoading(false);
    setValorRegistrar('');
    setObs('');
    setParcelas([]);
    setDesconto('');
    setDivisoesTecnicos([]);
    setDataPagamentoAgendado('');
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-lg w-[95vw] max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Registrar Pagamento</DialogTitle></DialogHeader>
        <div className="space-y-4 py-2">
          {/* Resumo do cliente */}
          <div className="bg-gray-50 rounded-xl p-4 border border-gray-100">
            <p className="font-bold text-gray-800 text-base mb-3">{pagamento?.cliente_nome}</p>
            {!todosPrecosDefinidos && (
              <div className="flex items-center gap-1.5 text-xs text-amber-700 font-semibold bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
                <AlertCircle className="w-3.5 h-3.5" /> Defina os preços usando o botão 🏷️ Preços antes de pagar
              </div>
            )}
            <div className="space-y-2 pt-3 border-t border-gray-200">
              <div className="bg-red-50 border border-red-200 rounded-lg px-3 py-2.5">
                <p className="text-xs text-red-600 font-semibold mb-0.5">💰 Débito Total</p>
                <p className="font-bold text-red-700 text-base">{totalDefinido > 0 ? formatCurrency(saldoComDesconto) : <span className="text-amber-500">A definir</span>}</p>
                {descontoEfetivo > 0.01 && (
                  <p className="text-[11px] text-orange-600 font-semibold mt-1">
                    🏷️ Desconto: -{formatCurrency(descontoEfetivo)} (saldo original: {formatCurrency(saldo)})
                  </p>
                )}
              </div>
              <div className="grid grid-cols-3 gap-2 text-center">
                <div><p className="text-xs text-gray-400">Total</p><p className="font-bold text-gray-800 text-sm">{totalDefinido > 0 ? formatCurrency(totalDefinido) : <span className="text-amber-500 text-xs">A definir</span>}</p></div>
                <div><p className="text-xs text-gray-400">Pago</p><p className="font-bold text-green-600 text-sm">{formatCurrency(totalPago)}</p></div>
                <div><p className="text-xs text-gray-400">Saldo</p><p className="font-bold text-red-600 text-sm">{formatCurrency(saldoComDesconto)}</p></div>
              </div>
            </div>
          </div>

          <div>
            <label className="text-xs sm:text-sm font-medium text-gray-700 mb-1.5 block">📅 Data de Agendamento (opcional)</label>
            <Input type="date" value={dataPagamentoAgendado} onChange={e => setDataPagamentoAgendado(e.target.value)} className="h-10 text-sm" />
            {dataPagamentoAgendado && <p className="text-xs text-gray-400 mt-1">Será notificado em {format(new Date(dataPagamentoAgendado + 'T12:00:00'), 'dd/MM/yyyy')}</p>}
          </div>

          <div>
           <label className="text-xs sm:text-sm font-medium text-gray-700 mb-1.5 block">Valor a registrar (R$)</label>
           <Input placeholder="0,00" value={valorRegistrar} onChange={e => setValorRegistrar(e.target.value)} className="h-11 sm:h-12 text-base sm:text-lg font-semibold" autoFocus />
           {saldoComDesconto > 0.01 && (
             <button onClick={() => setValorRegistrar(saldoComDesconto.toFixed(2).replace('.', ','))} className="text-xs text-blue-600 mt-2 underline">
               Preencher total ({formatCurrency(saldoComDesconto)})
             </button>
           )}
          </div>

          <div>
           <label className="text-xs sm:text-sm font-medium text-gray-700 mb-1.5 block">🏷️ Desconto (R$) — opcional</label>
           <Input
             placeholder="0,00"
             value={desconto}
             onChange={e => setDesconto(e.target.value)}
             className="h-10 text-sm"
           />
           <p className="text-[11px] text-gray-500 mt-1">Sera abatido do saldo do cliente.</p>
           {descontoNum > 0 && descontoNum > saldo + 0.01 && (
             <p className="text-[11px] text-amber-600 font-semibold mt-1">
               ⚠ Desconto maior que o saldo — sera limitado a {formatCurrency(saldo)}
             </p>
           )}
          </div>

          <div>
           <label className="text-xs sm:text-sm font-medium text-gray-700 mb-2 block">Método de pagamento</label>
           <div className="grid grid-cols-2 gap-1.5">
             {['PIX', 'Dinheiro', 'Crédito', 'Débito', 'Máquina', 'Transferência', 'PIX Técnico'].map(m => {
               const mapLabel = { 'Crédito': 'Cartão de Crédito', 'Débito': 'Cartão de Débito', 'Máquina': 'Máquina de Cartão' };
               const fullLabel = mapLabel[m] || m;
               return (
                 <button key={m} type="button" onClick={() => setMetodoPagamento(prev => prev === fullLabel ? '' : fullLabel)}
                   className={`flex items-center gap-2 px-2 sm:px-3 py-2 rounded-lg border text-xs sm:text-sm font-medium transition-all ${
                     metodoPagamento === fullLabel ? 'bg-blue-600 border-blue-600 text-white' : 'bg-white border-gray-200 text-gray-600 hover:border-blue-300 hover:bg-blue-50'
                   }`}>
                   <span className={`w-4 h-4 rounded border-2 flex items-center justify-center flex-shrink-0 ${metodoPagamento === fullLabel ? 'border-white bg-white' : 'border-gray-300'}`}>
                     {metodoPagamento === fullLabel && <span className="w-2 h-2 rounded-sm bg-blue-600 block" />}
                   </span>
                   {m}
                 </button>
               );
             })}
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs sm:text-sm font-medium text-gray-700">👤 Quem recebeu este valor?</label>
              <button
                type="button"
                onClick={() => setDivisoesTecnicos(prev => [...prev, { tecnico_id: '', valor: '' }])}
                className="text-[11px] text-blue-600 hover:text-blue-700 font-semibold underline"
              >
                + Dividir entre técnicos
              </button>
            </div>

            {divisoesTecnicos.length === 0 ? (
              <div className="px-3 py-2.5 rounded-lg border border-gray-200 bg-gray-50 text-sm text-gray-600">
                💼 ADM (caixa da empresa) — clique em "+ Dividir" para repassar a um ou mais técnicos
              </div>
            ) : (
              <div className="space-y-2">
                {divisoesTecnicos.map((div, idx) => {
                  const tec = tecnicos.find(t => t.tecnico_id === div.tecnico_id);
                  return (
                    <div key={idx} className="flex items-center gap-2 p-2 rounded-lg border border-blue-200 bg-blue-50/50">
                      <select
                        value={div.tecnico_id}
                        onChange={e => {
                          const arr = [...divisoesTecnicos];
                          arr[idx] = { ...arr[idx], tecnico_id: e.target.value };
                          setDivisoesTecnicos(arr);
                        }}
                        className="flex-1 h-9 px-2 text-sm rounded border border-gray-200 bg-white text-gray-700 focus:outline-none focus:border-blue-500"
                      >
                        <option value="">Selecione técnico...</option>
                        {tecnicos.map(t => (
                          <option key={t.tecnico_id} value={t.tecnico_id}>{t.tecnico_nome}</option>
                        ))}
                      </select>
                      <Input
                        placeholder="Valor R$"
                        value={div.valor}
                        onChange={e => {
                          const arr = [...divisoesTecnicos];
                          arr[idx] = { ...arr[idx], valor: e.target.value };
                          setDivisoesTecnicos(arr);
                        }}
                        className="w-24 h-9 text-sm font-semibold text-right"
                      />
                      <button
                        type="button"
                        onClick={() => setDivisoesTecnicos(prev => prev.filter((_, i) => i !== idx))}
                        className="h-9 w-9 flex items-center justify-center rounded text-red-500 hover:bg-red-50 flex-shrink-0"
                        aria-label="Remover divisão"
                        title="Remover técnico"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  );
                })}

                {/* Resumo da divisao */}
                {(() => {
                  const soma = divisoesTecnicos.reduce((s, d) => s + (parseFloat((d.valor || '').replace?.(',', '.') || d.valor) || 0), 0);
                  const restoAdm = Math.max(0, valorAtualNum - soma);
                  const excedeu = soma > valorAtualNum + 0.01;
                  return (
                    <div className={`flex items-center justify-between text-[11px] px-2 py-1.5 rounded ${
                      excedeu
                        ? 'bg-red-50 text-red-700 border border-red-200'
                        : 'bg-gray-50 text-gray-600 border border-gray-200'
                    }`}>
                      <span>
                        Total dividido: <span className="font-bold">{formatCurrency(soma)}</span>
                      </span>
                      <span>
                        {excedeu
                          ? `⚠ Excede em ${formatCurrency(soma - valorAtualNum)}`
                          : restoAdm > 0.01
                            ? <>Resto p/ ADM: <span className="font-bold">{formatCurrency(restoAdm)}</span></>
                            : '✓ Distribuído integralmente'}
                      </span>
                    </div>
                  );
                })()}

                <button
                  type="button"
                  onClick={() => setDivisoesTecnicos(prev => [...prev, { tecnico_id: '', valor: '' }])}
                  className="w-full text-xs text-blue-600 hover:text-blue-700 font-medium border border-dashed border-blue-300 rounded-lg py-1.5 hover:bg-blue-50"
                >
                  + Adicionar outro técnico
                </button>
              </div>
            )}
          </div>

          <div>
            <label className="text-sm font-medium text-gray-700 mb-1.5 block">Observação (opcional)</label>
            <Input placeholder="Ex: referência, número do comprovante..." value={obs} onChange={e => setObs(e.target.value)} />
          </div>

        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancelar</Button>
          <Button onClick={handleSave} disabled={
            loading
            || saldo <= 0
            || !todosPrecosDefinidos
            || (valorAtualNum <= 0 && descontoEfetivo <= 0)
            || (valorAtualNum > 0 && !metodoPagamento)
          } className="bg-green-600 hover:bg-green-700 text-white disabled:opacity-50">
            {loading ? 'Salvando...' : '✓ Confirmar Pagamento'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AgendarDataModal({ open, onClose, pagamento, onSave }) {
  const [data, setData] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (open && pagamento) {
      setData(pagamento.data_pagamento_agendado || '');
    }
  }, [open, pagamento]);

  const handleSave = async () => {
    if (!data) return toast.error('Informe a data');
    setLoading(true);
    await onSave(pagamento, data);
    setLoading(false);
    setData('');
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-sm w-[95vw]">
        <DialogHeader><DialogTitle>Agendar Data de Pagamento</DialogTitle></DialogHeader>
        <div className="py-3 space-y-3">
          <p className="text-sm text-gray-600 bg-gray-50 p-3 rounded-lg">
            <span className="font-semibold">{pagamento?.cliente_nome}</span>
            <br />
            <TipoServicoDisplay value={pagamento?.tipo_servico} />
          </p>
          <div>
            <label className="text-sm font-medium text-gray-700 mb-1.5 block">📅 Data que o cliente vai pagar</label>
            <Input type="date" value={data} onChange={e => setData(e.target.value)} className="h-11" autoFocus />
            {data && <p className="text-xs text-blue-600 mt-2">Você será notificado em {format(new Date(data + 'T12:00:00'), 'dd/MM/yyyy')}</p>}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancelar</Button>
          <Button onClick={handleSave} disabled={loading} className="bg-blue-600 hover:bg-blue-700 text-white">
            {loading ? 'Agendando...' : '✓ Agendar'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function EditarValorModal({ open, onClose, pagamento, onSave }) {
  const [valor, setValor] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => { if (open && pagamento) setValor(String(pagamento.valor_total || '').replace('.', ',')); }, [open, pagamento]);

  const handleSave = async () => {
    const v = parseFloat(valor.replace(',', '.'));
    if (!v || v <= 0) return toast.error('Valor inválido');
    setLoading(true);
    await onSave(pagamento, v);
    setLoading(false);
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-sm w-[95vw] max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Editar Valor do Serviço</DialogTitle></DialogHeader>
        <div className="py-3 space-y-3">
          <p className="text-sm text-gray-500 bg-gray-50 p-3 rounded-lg">{pagamento?.cliente_nome} — {formatTipoServicoCompact(pagamento?.tipo_servico)}</p>
          <div>
            <label className="text-sm font-medium text-gray-700 mb-1.5 block">Novo valor (R$)</label>
            <Input value={valor} onChange={e => setValor(e.target.value)} className="h-12 text-lg font-semibold" autoFocus />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancelar</Button>
          <Button onClick={handleSave} disabled={loading} className="bg-blue-600 hover:bg-blue-700 text-white">
            {loading ? 'Salvando...' : 'Salvar'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DetalhesClienteModal({ open, onClose, pagamento }) {
  const records = pagamento?._records || (pagamento ? [pagamento] : []);

  // Agrupar cada tipo de serviço com suas ocorrências individuais
  const servicosAgrupados = useMemo(() => {
    const groups = {};
    records.forEach(r => {
      // Contar quantas vezes cada tipo aparece dentro deste record
      const tiposRaw = (r.tipo_servico || 'Sem tipo').split('+').map(s => s.trim()).filter(Boolean);
      const contagem = {};
      tiposRaw.forEach(t => { contagem[t] = (contagem[t] || 0) + 1; });
      const tiposUnicos = Object.keys(contagem);
      const totalTipos = tiposRaw.length;
      const valorPorUnitario = totalTipos > 0 ? (r.valor_total || 0) / totalTipos : 0;

      tiposUnicos.forEach(tipo => {
        const qtdNesteRecord = contagem[tipo];
        if (!groups[tipo]) groups[tipo] = { tipo, totalQtd: 0, ocorrencias: [] };
        groups[tipo].totalQtd += qtdNesteRecord;
        groups[tipo].ocorrencias.push({
          data: r.data_conclusao,
          equipe: r.equipe_nome,
          qtd: qtdNesteRecord,
          valorTotal: valorPorUnitario * qtdNesteRecord,
          valorUnitario: valorPorUnitario,
          id: r.id,
        });
      });
    });
    return Object.values(groups).sort((a, b) => b.totalQtd - a.totalQtd);
  }, [records]);

  const totalGeral = records.reduce((s, r) => s + (isValorPlaceholder(r.valor_total) ? 0 : (r.valor_total || 0)), 0);
  const totalPago = records.reduce((s, r) => s + (r.valor_pago || 0), 0);
  const saldo = totalGeral - totalPago;

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-lg w-[95vw] max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Eye className="w-5 h-5 text-blue-600" />
            Detalhes — {pagamento?.cliente_nome}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-4 py-2">
          {/* Resumo financeiro */}
          <div className="grid grid-cols-3 gap-2">
            <div className="bg-gray-50 rounded-xl p-3 text-center border border-gray-100">
              <p className="text-xs text-gray-400 mb-0.5">Serviços</p>
              <p className="font-bold text-gray-800 text-lg">{records.length}</p>
            </div>
            <div className="bg-blue-50 rounded-xl p-3 text-center border border-blue-100">
              <p className="text-xs text-gray-400 mb-0.5">Faturado</p>
              <p className="font-bold text-blue-700 text-sm">{formatCurrency(totalGeral)}</p>
            </div>
            <div className={`rounded-xl p-3 text-center border ${saldo > 0.01 ? 'bg-red-50 border-red-100' : 'bg-green-50 border-green-100'}`}>
              <p className="text-xs text-gray-400 mb-0.5">{saldo > 0.01 ? 'Em débito' : 'Quitado'}</p>
              <p className={`font-bold text-sm ${saldo > 0.01 ? 'text-red-600' : 'text-green-600'}`}>{formatCurrency(saldo)}</p>
            </div>
          </div>

          {/* Serviços agrupados por tipo */}
          <div>
            <p className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">Serviços Realizados</p>
            <div className="space-y-3">
              {servicosAgrupados.map((g) => {
                const qtd = g.totalQtd;
                const totalTipo = g.ocorrencias.reduce((s, o) => s + (o.valorTotal || 0), 0);
                const valorUnitario = qtd > 0 ? totalTipo / qtd : 0;
                return (
                  <div key={g.tipo} className="border border-gray-200 rounded-xl overflow-hidden">
                    {/* Cabeçalho do tipo */}
                    <div className="flex items-center justify-between px-4 py-3 bg-blue-50 border-b border-blue-100">
                      <div className="flex items-center gap-2.5">
                        <span className="w-7 h-7 rounded-full bg-blue-600 text-white text-xs font-bold flex items-center justify-center flex-shrink-0">
                          {qtd > 1 ? `x${qtd}` : '1'}
                        </span>
                        <span className="text-sm font-semibold text-gray-800">{g.tipo}</span>
                      </div>
                      <div className="text-right">
                        <p className="font-bold text-blue-700 text-sm">{formatCurrency(totalTipo)}</p>
                        {qtd > 1 && valorUnitario > 0 && (
                          <p className="text-xs text-gray-400">{formatCurrency(valorUnitario)} / un.</p>
                        )}
                      </div>
                    </div>
                    {/* Ocorrências individuais por data */}
                    <div className="divide-y divide-gray-50">
                      {g.ocorrencias.map((o, i) => (
                        <div key={i} className="flex items-center justify-between px-4 py-2.5 bg-white text-xs">
                          <div className="flex items-center gap-2 text-gray-500">
                            <Calendar className="w-3.5 h-3.5 text-blue-400 flex-shrink-0" />
                            <span className="font-medium text-gray-700">
                              {o.data ? format(parseISO(o.data), 'dd/MM/yyyy', { locale: ptBR }) : '—'}
                            </span>
                            {o.qtd > 1 && <span className="bg-blue-100 text-blue-600 px-1.5 rounded font-semibold">x{o.qtd}</span>}
                            {o.equipe && (
                              <span className="text-blue-500 font-medium">· 👷 {o.equipe}</span>
                            )}
                          </div>
                          {o.valorTotal > 0 && (
                            <span className="font-semibold text-gray-700">{formatCurrency(o.valorTotal)}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Total final */}
          <div className="flex items-center justify-between bg-gray-50 border border-gray-200 rounded-xl px-4 py-3">
            <div>
              <p className="text-xs text-gray-500">Total faturado</p>
              <p className="font-bold text-gray-800">{formatCurrency(totalGeral)}</p>
            </div>
            <div className="text-right">
              <p className="text-xs text-gray-500">Já pago</p>
              <p className="font-bold text-green-600">{formatCurrency(totalPago)}</p>
            </div>
            {saldo > 0.01 && (
              <div className="text-right">
                <p className="text-xs text-gray-500">Saldo</p>
                <p className="font-bold text-red-600">{formatCurrency(saldo)}</p>
              </div>
            )}
          </div>
        </div>
        <DialogFooter><Button variant="outline" onClick={onClose}>Fechar</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function HistoricoModal({ open, onClose, pagamento }) {
  const records = pagamento?._records || (pagamento ? [pagamento] : []);
  // Merge historico de todos os records
  const todosPagamentos = records.flatMap(r => (r.historico_pagamentos || []).map(h => ({ ...h, _equipe: r.equipe_nome }))).sort((a, b) => (parseHistoricoData(a.data)?.getTime() || 0) - (parseHistoricoData(b.data)?.getTime() || 0));

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-lg w-[95vw] max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Histórico — {pagamento?.cliente_nome}</DialogTitle></DialogHeader>
        <div className="space-y-4 py-2">
          <TipoServicoDisplay value={pagamento?.tipo_servico} />

          {/* Serviços realizados */}
          {records.length > 0 && (
            <div>
              <p className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">Serviços Realizados ({records.length})</p>
              <div className="space-y-1.5">
                {records.map((r, i) => (
                  <div key={r.id || i} className="flex items-center justify-between bg-blue-50 border border-blue-100 rounded-lg px-4 py-2.5">
                    <div>
                      <p className="text-xs font-semibold text-gray-700">
                        {r.data_conclusao ? format(parseISO(r.data_conclusao), "dd/MM/yyyy HH:mm", { locale: ptBR }) : '—'}
                      </p>
                      {r.equipe_nome && <p className="text-xs text-blue-600">👷 {r.equipe_nome}</p>}
                    </div>
                    <span className="font-semibold text-gray-700 text-sm">{formatCurrency(r.valor_total)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Histórico de pagamentos */}
          <div>
            <p className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">Pagamentos Registrados</p>
            {!todosPagamentos.length ? (
              <p className="text-sm text-gray-400 text-center py-4">Nenhum pagamento registrado</p>
            ) : (
              <div className="space-y-2">
                {todosPagamentos.map((h, i) => (
                  <div key={i} className={`flex items-center justify-between border rounded-lg px-4 py-2.5 ${h.agendada ? 'bg-blue-50 border-blue-100' : 'bg-gray-50 border-gray-100'}`}>
                    <div>
                      <div className="flex items-center gap-1.5">
                        {h.agendada && <Calendar className="w-3 h-3 text-blue-500" />}
                        <p className="text-xs font-medium text-gray-700">{h.data}</p>
                        {h.agendada && <span className="text-xs bg-blue-100 text-blue-600 px-1.5 rounded font-medium">Agendado</span>}
                      </div>
                      {h.observacao && !h.agendada && <p className="text-xs text-gray-400">{h.observacao}</p>}
                    </div>
                    <span className={`font-bold ${h.agendada ? 'text-blue-600' : 'text-green-600'}`}>{formatCurrency(h.valor)}</span>
                  </div>
                ))}
                <div className="flex justify-between font-semibold text-sm px-4 py-2 bg-green-50 border border-green-200 rounded-lg">
                  <span>Total pago</span>
                  <span className="text-green-700">{formatCurrency(pagamento?.valor_pago)}</span>
                </div>
              </div>
            )}
          </div>
        </div>
        <DialogFooter><Button variant="outline" onClick={onClose}>Fechar</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Card compacto estilo tabela com expansão
function LinhaTabela({ pag, onPagar, onEditarValor, onHistorico, onDelete, onDetalhes, onDefinirPreco, onAgendarData, alertaDinheiro, onDismissAlerta, onMarcarPago, onReverterPagamento, indicacao = '', onSalvarIndicacao }) {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [expandido, setExpandido] = useState(false);
  // Indicacao: anotacao opcional de quem indicou o cliente. Visual discreto —
  // nao e alerta nem obrigacao, so uma informacao a mais na linha.
  const [editandoIndic, setEditandoIndic] = useState(false);
  const [rascunhoIndic, setRascunhoIndic] = useState('');
  const [salvandoIndic, setSalvandoIndic] = useState(false);
  const salvarIndic = async () => {
    if (salvandoIndic || !onSalvarIndicacao) return;
    setSalvandoIndic(true);
    try {
      await onSalvarIndicacao(pag, rascunhoIndic.trim());
      setEditandoIndic(false);
    } finally {
      setSalvandoIndic(false);
    }
  };
  const records = pag._records || [pag];
  const saldo = calcularSaldo(pag.valor_total, pag.valor_pago);
  const _valorPago = pag.valor_pago || 0;
  // ehPlaceholderCard: usa grupo se houver _records (mixed group), senao olha o pag direto
  const ehPlaceholderCard = pag._records?.length > 0
    ? grupoTemPlaceholder(pag)
    : isValorPlaceholder(pag.valor_total) && (pag.valor_pago || 0) === 0;
  // "Pago" EXIGE pagamento real: sem nenhum valor pago, nunca é quitado (evita
  // que serviço sem preço / saldo 0 / recém-precificado apareça como pago).
  // E nunca é "pago" enquanto houver serviço NOVO aguardando preço no grupo:
  // cliente com serviços antigos quitados + serviço novo sem preço deve voltar
  // a mostrar 💲 DEFINIR PREÇO com o botão Preço (antes o cartão ficava ✓Pago
  // e escondia todos os botões, impedindo precificar o serviço novo).
  const isPago = !ehPlaceholderCard && _valorPago > 0 && (pag.status === 'pago' || saldo <= 1.0);
  const isParcial = !isPago && pag.status === 'parcial' && _valorPago > 0;
  const temHistoricoReal = (pag.historico_pagamentos || []).some(h => !h.agendada && !h.consolidado);
  // Mostrar 100% apenas se realmente pago — evitar display enganoso
  const pct = pag.valor_total > 0
    ? isPago ? 100 : Math.min(99, Math.round((_valorPago / pag.valor_total) * 100))
    : 0;
  const temPrecoDefinido = pag.valor_total > 0 && !isValorPlaceholder(pag.valor_total);
  const dataAgendada = pag.data_pagamento_agendado ? parseISO(pag.data_pagamento_agendado) : null;
  const hoje = new Date();
  const chegoDataAgendada = dataAgendada && isAfter(hoje, dataAgendada) && !isPago;

  // Próxima parcela agendada no histórico (para exibir em serviços parciais)
  const proximaParcelaAgendada = useMemo(() => {
    if (!isParcial) return null;
    // Busca em _records E no próprio pag (caso agrupado com um único registro)
    const fontes = records.length > 0 ? records : [pag];
    const todasParcelas = [
      ...(pag.historico_pagamentos || []).filter(h => h.agendada),
      ...fontes.flatMap(r => (r.historico_pagamentos || []).filter(h => h.agendada)),
    ];
    // Deduplica por data+valor
    const unicas = todasParcelas.filter((p, i, arr) =>
      arr.findIndex(x => x.data === p.data && x.valor === p.valor) === i
    );
    if (!unicas.length) return null;
    const parseData = (d) => {
      if (!d) return null;
      const parte = d.split(' ')[0].split('/');
      if (parte.length === 3) return new Date(`${parte[2]}-${parte[1]}-${parte[0]}T12:00:00`);
      return null;
    };
    const comDatas = unicas.map(p => ({ ...p, _date: parseData(p.data) })).filter(p => p._date);
    const futuras = comDatas.filter(p => p._date >= hoje);
    if (futuras.length) return futuras.sort((a, b) => a._date - b._date)[0];
    return comDatas.sort((a, b) => b._date - a._date)[0] || null;
  }, [isParcial, records, pag]);

  return (
    <div className={`border-2 rounded-lg transition-all ${
      ehPlaceholderCard && !isPago
        ? 'border-yellow-500 bg-yellow-50 shadow-lg shadow-yellow-200 ring-2 ring-yellow-400/50'
        : chegoDataAgendada
        ? 'border-orange-400 bg-orange-50 shadow-md shadow-orange-200'
        : expandido
        ? 'border-blue-300 bg-blue-50/30'
        : 'border-gray-200 hover:border-gray-300'
    }`}>
      <div onClick={() => setExpandido(!expandido)} className={`flex flex-col sm:flex-row sm:items-center gap-3 px-4 py-3 cursor-pointer transition-colors ${expandido ? 'bg-white border-b border-blue-200' : 'hover:bg-gray-50/50'}`}>
        <div className="flex items-center gap-2 flex-1 min-w-0 w-full sm:w-auto">
        {chegoDataAgendada && <span className="text-lg flex-shrink-0 animate-pulse" title="Data de agendamento chegou!">🔔</span>}
          <div className={`w-8 h-8 rounded-lg flex items-center justify-center text-white text-xs font-bold flex-shrink-0 ${
            chegoDataAgendada ? 'bg-orange-500' : isPago ? 'bg-green-500' : isParcial ? 'bg-amber-500' : 'bg-blue-500'
          }`}>
            {pag.cliente_nome?.charAt(0).toUpperCase() || '?'}
          </div>
          <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            {alertaDinheiro && (
              <button
                onClick={(e) => { e.stopPropagation(); onDismissAlerta(alertaDinheiro); }}
                className="flex items-center gap-1 bg-yellow-400 hover:bg-yellow-500 text-yellow-900 font-bold text-xs px-2 py-1 rounded-lg border-2 border-yellow-500 shadow-md animate-pulse flex-shrink-0"
                title="Clique para confirmar visualização: cliente pagou em dinheiro"
              >
                <AlertTriangle className="w-3.5 h-3.5" />
                💵 DINHEIRO — confirmar
              </button>
            )}
            <p className="font-semibold text-sm text-gray-800">{pag.cliente_nome}</p>
              {pag.data_pagamento_agendado && (
                <span className="text-xs bg-purple-100 text-purple-700 px-2 py-1 rounded font-semibold flex-shrink-0">
                  📅 {format(toLocalDateSafe(pag.data_pagamento_agendado), 'dd/MM')}
                </span>
              )}
              {isParcial && proximaParcelaAgendada && (
                <span className="text-xs bg-amber-100 text-amber-700 px-2 py-1 rounded font-semibold flex-shrink-0">
                  📅 {proximaParcelaAgendada.data.split(' ')[0].split('/').slice(0,2).join('/')}
                </span>
              )}
            </div>
            <p className="text-xs text-gray-500 truncate">{pag._tipoResumido || formatTipoServicoCompact(pag.tipo_servico)}</p>
          </div>
        </div>

        {/* Indicacao — quem indicou o cliente (opcional, visual suave) */}
        <div className="w-full sm:w-36 flex-shrink-0 min-w-0" onClick={(e) => e.stopPropagation()}>
          {editandoIndic ? (
            <div className="flex items-center gap-1">
              <input
                autoFocus
                value={rascunhoIndic}
                onChange={(e) => setRascunhoIndic(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') salvarIndic();
                  if (e.key === 'Escape') setEditandoIndic(false);
                }}
                placeholder="Quem indicou?"
                maxLength={60}
                className="w-full min-w-0 text-xs px-2 py-1 rounded border border-gray-300 bg-white text-gray-800 outline-none focus:border-blue-400"
              />
              <button
                onClick={salvarIndic}
                disabled={salvandoIndic}
                className="text-xs font-semibold text-blue-600 hover:text-blue-700 px-1 flex-shrink-0 disabled:opacity-50"
              >
                {salvandoIndic ? '...' : 'OK'}
              </button>
            </div>
          ) : (
            <button
              onClick={() => { setRascunhoIndic(indicacao || ''); setEditandoIndic(true); }}
              className={`w-full text-left text-xs truncate px-1.5 py-1 rounded transition-colors hover:bg-gray-100 ${indicacao ? 'text-gray-500 hover:text-gray-700' : 'text-gray-300 hover:text-gray-500'}`}
              title={indicacao ? `Indicacao: ${indicacao} — clique para editar` : 'Anotar quem indicou este cliente (opcional)'}
            >
              {indicacao ? `\u{1F464} ${indicacao}` : 'Indicação'}
            </button>
          )}
        </div>

        <div className="flex items-center justify-between w-full sm:w-auto gap-3">
          <div className="text-left flex-shrink-0">
            <p className="text-xs text-gray-400">Valor</p>
            <p className={`font-semibold text-sm ${(pag.valor_total === 0 || ehPlaceholderCard) ? 'text-amber-600' : 'text-gray-800'}`}>
              {(pag.valor_total === 0 || ehPlaceholderCard) ? 'A def.' : formatCurrency(pag.valor_total).replace('R$', '').trim()}
            </p>
          </div>
          <div className="flex-shrink-0">
            {isPago
              ? <Badge className="bg-green-100 text-green-700 border border-green-200 text-xs">✓ Pago</Badge>
              : ehPlaceholderCard
              ? <Badge className="bg-yellow-500 text-white border border-yellow-600 font-bold text-xs animate-pulse shadow-md">💲 DEFINIR PREÇO</Badge>
              : isParcial
              ? <Badge className="bg-amber-100 text-amber-700 border border-amber-200 text-xs">Parcial</Badge>
              : pag.data_pagamento_agendado
              ? <Badge className="bg-purple-100 text-purple-700 border border-purple-200 text-xs">📅 Agendado</Badge>
              : <Badge className="bg-red-100 text-red-700 border border-red-200 text-xs">Pendente</Badge>
            }
          </div>
        </div>

        <div className="w-full sm:w-16 flex-shrink-0">
          <div className="w-full bg-gray-200 rounded-full h-1.5">
            <div className={`h-1.5 rounded-full transition-all ${isPago ? 'bg-green-500' : isParcial ? 'bg-amber-500' : 'bg-red-400'}`}
              style={{ width: `${pct}%` }} />
          </div>
          <p className="text-xs text-gray-400 text-right mt-0.5">{pct}%</p>
        </div>

        <div className="flex items-center gap-1 flex-shrink-0 overflow-x-auto" onClick={(e) => e.stopPropagation()}>
          <button onClick={() => onDetalhes(pag)} className="p-1.5 rounded text-gray-400 hover:text-purple-600 hover:bg-purple-50 flex-shrink-0" title="Detalhes">
            <Eye className="w-4 h-4" />
          </button>
          {isAdmin && (
            <button onClick={() => gerarPDFCobranca(pag)} className="p-1.5 rounded text-gray-400 hover:text-green-700 hover:bg-green-50 flex-shrink-0" title="PDF para cliente">
              <FileDown className="w-4 h-4" />
            </button>
          )}
          <button onClick={() => onHistorico(pag)} className="p-1.5 rounded text-gray-400 hover:text-blue-600 hover:bg-blue-50 flex-shrink-0" title="Histórico">
            <History className="w-4 h-4" />
          </button>
          {!isPago && (
            <>
              <button onClick={() => onDefinirPreco(pag)} className="px-2 py-1 text-xs bg-blue-600 hover:bg-blue-700 text-white rounded font-semibold whitespace-nowrap">
                Preço
              </button>
              {pag.telefone && (
                <a href={getWhatsApp(pag.telefone)} target="_blank" rel="noopener noreferrer" className="px-3 py-1.5 rounded-lg bg-green-600 hover:bg-green-700 text-white font-semibold text-xs flex items-center gap-1.5 flex-shrink-0 shadow-md hover:shadow-lg transition-all" title="WhatsApp">
                  <MessageCircle className="w-4 h-4" />
                  <span className="hidden sm:inline">WhatsApp</span>
                </a>
              )}
              {/* Agendar e Pagar só aparecem APÓS precificar — serviço aguardando preço não pode ser agendado/pago */}
              {!ehPlaceholderCard && (
                <>
                  <button onClick={() => onAgendarData(pag)} className="px-2 py-1 text-xs bg-purple-600 hover:bg-purple-700 text-white rounded font-semibold whitespace-nowrap flex items-center gap-1">
                    <Calendar className="w-3 h-3" /> Agendar
                  </button>
                  <button onClick={() => onPagar(pag)} className="px-2 py-1 text-xs bg-green-600 hover:bg-green-700 text-white rounded font-semibold whitespace-nowrap">
                    Pagar
                  </button>
                </>
              )}
              {isAdmin && isParcial && pct >= 90 && onMarcarPago && (
                <button
                  onClick={() => { if (confirm(`Marcar "${pag.cliente_nome}" como pago (${formatCurrency(pag.valor_total)})?`)) onMarcarPago(pag); }}
                  className="px-2 py-1 text-xs bg-emerald-700 hover:bg-emerald-800 text-white rounded font-semibold whitespace-nowrap"
                  title="Forçar status pago (diferença por arredondamento)"
                >
                  ✓ Quitar
                </button>
              )}
            </>
          )}
          {isAdmin && temHistoricoReal && onReverterPagamento && (
            <button
              onClick={() => { if (confirm(`Reverter último pagamento de "${pag.cliente_nome}"?`)) onReverterPagamento(pag); }}
              className="p-1.5 rounded text-orange-500 hover:bg-orange-50 flex-shrink-0"
              title="Reverter último pagamento"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
          )}
          <button onClick={() => onDelete(pag)} className="p-1.5 rounded text-red-500 hover:bg-red-50 flex-shrink-0" title="Excluir">
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      </div>

      {expandido && (
        <div className="px-4 py-3 bg-white border-t border-blue-200 space-y-2 text-sm">
          {pag.telefone && (
            <div className="flex items-center justify-between flex-wrap gap-2">
              <span className="text-gray-600">Contato:</span>
              <a href={getWhatsApp(pag.telefone)} target="_blank" rel="noopener noreferrer" className="text-green-600 hover:text-green-700 font-medium flex items-center gap-1">
                <MessageCircle className="w-3.5 h-3.5" />
                {formatPhone(pag.telefone)}
              </a>
            </div>
          )}
          {pag.equipe_nome && (
            <div className="flex items-center justify-between flex-wrap gap-2">
              <span className="text-gray-600">Equipe:</span>
              <span className="text-gray-800 font-medium">👷 {pag.equipe_nome}</span>
            </div>
          )}
          <div className="flex items-center justify-between flex-wrap gap-2">
            <span className="text-gray-600">Data:</span>
            <span className="text-gray-800 font-medium text-xs">
              {pag.data_conclusao ? format(parseISO(pag.data_conclusao), 'dd/MM/yyyy HH:mm', { locale: ptBR }) : '-'}
            </span>
          </div>
          {pag._records && pag._records.length > 1 && (
            <div className="text-xs text-gray-600">
              <span className="font-medium">Serviços: {pag._records.length} registros</span>
            </div>
          )}
          {chegoDataAgendada && (
            <div className="flex items-center gap-2 text-xs text-orange-700 bg-orange-100 border border-orange-300 rounded px-3 py-2 font-semibold">
              <span>🔔 COBRAR HOJE! ({format(dataAgendada, 'dd/MM/yyyy')})</span>
            </div>
          )}
          {pag.data_pagamento_agendado && !chegoDataAgendada && (
            <div className="flex items-center gap-2 text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded px-3 py-2">
              <Calendar className="w-3.5 h-3.5" />
              <span>Agendado para: {format(dataAgendada, 'dd/MM/yyyy')}</span>
            </div>
          )}
          {!isPago && temPrecoDefinido && saldo > 0.01 && (
            <div className="flex items-center justify-between bg-red-50 border border-red-200 rounded px-3 py-2">
              <span className="text-red-700 font-semibold text-xs">Saldo devido:</span>
              <span className="text-red-700 font-bold">{formatCurrency(saldo)}</span>
            </div>
          )}
          {!temPrecoDefinido && (
            <div className="flex items-center gap-2 text-xs text-red-600 bg-red-50 border border-red-200 rounded px-3 py-2 font-semibold animate-pulse">
              <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 animate-bounce" />
              <span>🚨 CRÍTICO: Defina o preço deste serviço antes de aceitar pagamento!</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function TabelaPagamentos({ lista, onPagar, onEditarValor, onHistorico, onDelete, onDetalhes, onDefinirPreco, onAgendarData, emptyMsg, alertasDinheiro = [], onDismissAlerta, onMarcarPago, onReverterPagamento, indicacoes = {}, onSalvarIndicacao }) {
  return (
    <div className="space-y-2">
      {lista.length === 0 ? (
        <div className="text-center py-14 text-gray-400 bg-white rounded-lg border border-gray-200">
          <Clock className="w-10 h-10 mx-auto mb-2 opacity-30" />
          <p className="text-sm">{emptyMsg}</p>
        </div>
      ) : lista.map(p => {
        const alertaDinheiro = alertasDinheiro.find(n => chaveIdentidadeCliente(n.cliente_nome, n.telefone) === chaveIdentidadeCliente(p.cliente_nome, p.telefone) && !n.lida);
        return (
          <LinhaTabela key={p.id} pag={p} onPagar={onPagar} onEditarValor={onEditarValor} onHistorico={onHistorico} onDelete={onDelete} onDetalhes={onDetalhes} onDefinirPreco={onDefinirPreco} onAgendarData={onAgendarData} alertaDinheiro={alertaDinheiro} onDismissAlerta={onDismissAlerta} onMarcarPago={onMarcarPago} onReverterPagamento={onReverterPagamento} indicacao={indicacoes[chaveIdentidadeCliente(p.cliente_nome, p.telefone)] || p.indicacao || ''} onSalvarIndicacao={onSalvarIndicacao} />
        );
      })}
    </div>
  );
}

export default function PagamentosClientes() {
  return (
    <TechnicianAccessBlock>
      <PagamentosClientesContent />
    </TechnicianAccessBlock>
  );
}

function PagamentosClientesContent() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();

  // Bloquear acesso para não-admins
  const isAdmin = user?.role === 'admin';

  const criandoIds = useRef(new Set());
  const deletedAtendimentoIds = useRef(new Set(
    JSON.parse(localStorage.getItem('pag_deleted_atend_ids') || '[]')
  ));
  const secaoSemPrecoRef = useRef(null);
  const secaoCobrarRef = useRef(null);
  const autoArquivadoRef = useRef(false);

  const [searchTerm, setSearchTerm] = useState('');
  const debouncedSearch = useDebounce(searchTerm);
  const [highlightSecao, setHighlightSecao] = useState('');

  // Ler parâmetro de URL e fazer scroll
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const h = params.get('highlight');
    if (h) {
      setHighlightSecao(h);
      const timer = setTimeout(() => {
        const ref = h === 'sempreco' ? secaoSemPrecoRef : h === 'cobrar' ? secaoCobrarRef : null;
        if (ref?.current) ref.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 800);
      return () => clearTimeout(timer);
    }
  }, []);

  const { data: notificacoesDinheiro = [], refetch: refetchNotif } = useQuery({
    queryKey: ['notif-dinheiro'],
    // filterAll pagina. Sem limite vinham so 50 notificacoes nao lidas, e
    // com milhares acumuladas os alertas de "Pagamento em Dinheiro" mais
    // antigos simplesmente nunca apareciam na tela.
    queryFn: () => filterAll('Notificacao', { tipo: 'pagamento_agendado', lida: false }),
  });
  const alertasDinheiro = notificacoesDinheiro.filter(n => n.titulo?.includes('Pagamento em Dinheiro') || n.titulo?.includes('💵'));

  const handleDismissAlerta = async (notif) => {
    await base44.entities.Notificacao.update(notif.id, { lida: true });
    refetchNotif();
    toast.success('✅ Pagamento em dinheiro confirmado!');
  };

  const [pagarModal, setPagarModal] = useState(null);
  const [precosModal, setPrecosModal] = useState(null);
  // Toggle entre vista de Pagamentos (default) e Despesas
  const [viewModeRoot, setViewModeRoot] = useState('pagamentos');
  const [editarModal, setEditarModal] = useState(null);
  const [historicoModal, setHistoricoModal] = useState(null);
  const [detalhesModal, setDetalhesModal] = useState(null);
  const [agendarDataModal, setAgendarDataModal] = useState(null);
  const [abaAtiva, setAbaAtiva] = useState('semana');
  const [diagModalOpen, setDiagModalOpen] = useState(false);
  const [diagSincronizando, setDiagSincronizando] = useState(false);
  const [precosSyncKey, setPrecosSyncKey] = useState(0);
  const [abrirRelatorio, setAbrirRelatorio] = useState(false);
  const [compartilharModal, setCompartilharModal] = useState(null);
  // Cobranca aguardando confirmacao de exclusao
  const [confirmExcluir, setConfirmExcluir] = useState(null);
  const [excluindo, setExcluindo] = useState(false);
  // "Pagos" começa DESATIVADO a cada visita: a tela é de cobrança, então abre
  // mostrando só o que falta receber. O ADM ativa o filtro quando precisar.
  const [filtroStatus, setFiltroStatus] = useState(['pendente', 'parcial', 'agendado']);

  const toggleFiltroStatus = (status) => {
    setFiltroStatus(prev =>
      prev.includes(status) ? prev.filter(s => s !== status) : [...prev, status]
    );
  };

  const handleExportarExcel = async () => {
    const statusFiltros = filtroStatus.length === 0 ? ['pendente', 'parcial', 'agendado', 'pago'] : filtroStatus;

    // Excel de cobranca: NUNCA mostra quem ja pagou ou esta efetivamente quitado.
    // Tambem exclui devedores com saldo <= R$10 (cobranca pequena nao vale a planilha).
    const lista = pagamentos.filter(p =>
      statusFiltros.includes(p.status) &&
      !isApenasTiposIgnorados(p.tipo_servico) &&
      !isEfetivamentePago(p)
    );

    const agrupado = {};
    lista.forEach(p => {
      const key = chaveIdentidadeCliente(p.cliente_nome, p.telefone);
      if (!agrupado[key]) {
        agrupado[key] = {
          cliente_nome: p.cliente_nome,
          telefone: p.telefone,
          valor_total: 0,
          valor_pago: 0,
          datas_agendadas: [],
          status: p.status,
        };
      }
      agrupado[key].valor_total += p.valor_total || 0;
      agrupado[key].valor_pago += p.valor_pago || 0;
      if (p.data_pagamento_agendado) agrupado[key].datas_agendadas.push(p.data_pagamento_agendado);
      const prioridade = { pendente: 0, agendado: 1, parcial: 2, pago: 3 };
      if ((prioridade[p.status] || 0) > (prioridade[agrupado[key].status] || 0)) {
        agrupado[key].status = p.status;
      }
    });

    const rows = Object.values(agrupado).map(c => {
      const vt = c.valor_total || 0;
      const vp = c.valor_pago || 0;
      return {
        'Cliente': c.cliente_nome || '',
        'Telefone': c.telefone ? c.telefone.replace(/\D/g, '').replace(/(\d{2})(\d{5})(\d{4})/, '($1) $2-$3') : '',
        'Total (R$)': parseFloat(vt.toFixed(2)),
        'Pago (R$)': parseFloat(vp.toFixed(2)),
        'Pendente (R$)': parseFloat(Math.max(0, vt - vp).toFixed(2)),
        'Status': c.status,
        'Datas Agendadas': c.datas_agendadas.join(', ') || '-',
      };
    });

    // Apos agrupar por cliente: remove quem deve <= R$10 no total
    const rowsFiltradas = rows.filter(r => r['Pendente (R$)'] > 10);
    rowsFiltradas.sort((a, b) => b['Pendente (R$)'] - a['Pendente (R$)']);

    if (rowsFiltradas.length === 0) {
      toast.info('Nenhum devedor com saldo acima de R$10 — planilha nao gerada.');
      return;
    }

    const label = statusFiltros.join('_');
    await exportarExcel(
      [{ name: 'Pagamentos Clientes', data: rowsFiltradas, colWidths: [28, 18, 14, 14, 14, 12, 22] }],
      `pagamentos_clientes_${label}_${format(new Date(), 'dd-MM-yyyy')}.xlsx`
    );
  };

  // Relatórios
  const [relFiltro, setRelFiltro] = useState('semana');
  const [relDataInicio, setRelDataInicio] = useState('');
  const [relDataFim, setRelDataFim] = useState('');
  const [relCliente, setRelCliente] = useState('');

  const { data: atendimentos = [] } = useQuery({
    queryKey: ['atendimentos-pag'],
    queryFn: () => listAll('Atendimento', '-data_conclusao'),
  });

  const { data: servicosConcluidos = [] } = useQuery({
    queryKey: ['servicos-concluidos-pag'],
    // filterAll pagina. Com .filter() direto vinham so 50 servicos — a
    // deteccao de cobranca faltante ficava cega para o resto do historico.
    queryFn: () => filterAll('Servico', { status: 'concluido' }, '-data_conclusao'),
  });

  const { data: pagamentos = [], isLoading } = useQuery({
    queryKey: ['pagamentos-clientes'],
    queryFn: () => listAll('PagamentoCliente', '-data_conclusao'),
  });

  // A indicacao e lida das proprias cobrancas ja carregadas — como ela e
  // gravada em TODOS os registros do cliente, um servico novo do mesmo cliente
  // ja aparece com o nome preenchido, sem precisar baixar a tabela de Clientes.
  const indicacoesPorCliente = useMemo(() => {
    const mapa = {};
    pagamentos.forEach(p => {
      if (!p.indicacao) return;
      const k = chaveIdentidadeCliente(p.cliente_nome, p.telefone);
      if (k && !mapa[k]) mapa[k] = p.indicacao;
    });
    return mapa;
  }, [pagamentos]);

  // Grava a indicacao nas cobrancas do cartao (a tela atualiza na hora pelo
  // cache) e replica no cadastro do Cliente em segundo plano, com busca
  // direcionada pelo nome em vez de listar todos os clientes.
  const handleSalvarIndicacao = async (pag, texto) => {
    const valor = (texto || '').trim();
    const registros = pag._records?.length ? pag._records : [pag];
    try {
      for (const r of registros) {
        if (r.id) await updateMutation.mutateAsync({ id: r.id, data: { indicacao: valor } });
      }
      toast.success(valor ? `Indicação salva: ${valor}` : 'Indicação removida.');
    } catch (err) {
      console.error('[indicacao] falha ao salvar', err);
      toast.error('Não foi possível salvar a indicação. Tente de novo.');
      return;
    }
    // Cadastro do cliente: melhor esforco, sem segurar a tela.
    (async () => {
      try {
        const chave = chaveIdentidadeCliente(pag.cliente_nome, pag.telefone);
        const achados = await base44.entities.Cliente.filter({ nome: pag.cliente_nome });
        const alvo = (achados || []).find(c => chaveIdentidadeCliente(c.nome, c.telefone) === chave)
          || (achados || [])[0];
        if (alvo?.id) await base44.entities.Cliente.update(alvo.id, { indicacao: valor });
      } catch (err) {
        console.warn('[indicacao] cadastro do cliente nao atualizado', err);
      }
    })();
  };

  // Lista de tecnicos para o Select "Quem recebeu este valor?" no modal de pagamento.
  const { data: tecnicosFinanceiros = [] } = useQuery({
    queryKey: ['tecnicos-financeiro-pag'],
    queryFn: async () => {
      const [tecFins, users] = await Promise.all([
        listAll('TecnicoFinanceiro'),
        listAll('User').catch(() => []),
      ]);
      // Não oferecer ex-usuário (acesso removido) na divisão do pagamento
      return filtrarTecnicosAtivos(tecFins, users);
    },
  });

  // LancamentoFinanceiro como AUTORIDADE: se tecnico recebeu comissao, entao
  // o servico foi concluido e DEVE ter PagamentoCliente. Usado pela Camada 4
  // de sincronizacao defensiva.
  const { data: lancamentosFinanceirosTodos = [] } = useQuery({
    queryKey: ['lancamentos-financeiros-sync'],
    queryFn: () => listAll('LancamentoFinanceiro'),
    enabled: isAdmin,
  });

  // Usuarios — usado para notificar ADMs quando detectar inconsistencia
  const { data: usuarios = [] } = useQuery({
    queryKey: ['usuarios-pag'],
    queryFn: () => listAll('User'),
    enabled: isAdmin,
  });

  // Índice O(1) por nome de cliente normalizado.
  // Sem isso, o auto-sync de atendimentos→pagamentos roda O(N×M) — a 30k atendimentos × 50k pagamentos
  // o navegador trava no useEffect de montagem.
  const pagamentosPorNome = useMemo(() => {
    const map = new Map();
    pagamentos.forEach(p => {
      const key = chaveIdentidadeCliente(p.cliente_nome, p.telefone);
      if (!key) return;
      const arr = map.get(key);
      if (arr) arr.push(p); else map.set(key, [p]);
    });
    return map;
  }, [pagamentos]);

  // Lookups por ID para resolver tipo_servico de pagamentos com campo vazio
  // (ex: sync antigo que nao copiou tipo_servico do atendimento/servico).
  const atendimentoPorId = useMemo(() => {
    const map = new Map();
    atendimentos.forEach(a => { if (a.id) map.set(a.id, a); });
    return map;
  }, [atendimentos]);

  const servicoPorId = useMemo(() => {
    const map = new Map();
    servicosConcluidos.forEach(s => { if (s.id) map.set(s.id, s); });
    return map;
  }, [servicosConcluidos]);

  // Enriquece um pagamento com tipo_servico resolvido via atendimento_id ou
  // servico_id quando o campo esta vazio. Retorna o objeto pagamento clonado
  // com tipo_servico preenchido (ou o original se ja tinha).
  const enriquecerTipoServico = (pag) => {
    if (!pag) return pag;
    const enrich = (rec) => {
      if (rec.tipo_servico && rec.tipo_servico.trim()) return rec;
      // Tenta atendimento primeiro, depois servico
      const aMatch = rec.atendimento_id ? atendimentoPorId.get(rec.atendimento_id) : null;
      const sMatch = rec.servico_id ? servicoPorId.get(rec.servico_id) : null;
      const tipoResolvido = (aMatch?.tipo_servico || sMatch?.tipo_servico || '').trim();
      return tipoResolvido ? { ...rec, tipo_servico: tipoResolvido } : rec;
    };
    const enriquecido = enrich(pag);
    if (pag._records && pag._records.length > 0) {
      enriquecido._records = pag._records.map(enrich);
    }
    return enriquecido;
  };

  // Antes, CADA gravacao disparava invalidateQueries e re-baixava a tabela
  // inteira de PagamentoCliente (mais de mil registros). Em rotinas que gravam
  // varios registros em sequencia isso virava N downloads completos — a causa
  // principal da demora pra salvar e pra mostrar o resultado.
  //
  // Agora a gravacao corrige o registro direto no cache (a tela atualiza na
  // hora) e UMA unica recarga de confirmacao e agendada para 4s depois da
  // ultima gravacao, em segundo plano.
  const resyncTimerRef = useRef(null);
  const agendarResyncPagamentos = useCallback(() => {
    if (resyncTimerRef.current) clearTimeout(resyncTimerRef.current);
    resyncTimerRef.current = setTimeout(() => {
      resyncTimerRef.current = null;
      queryClient.invalidateQueries({ queryKey: ['pagamentos-clientes'] });
    }, 4000);
  }, [queryClient]);

  useEffect(() => () => { if (resyncTimerRef.current) clearTimeout(resyncTimerRef.current); }, []);

  const patchPagamentoNoCache = useCallback((id, data, retorno) => {
    queryClient.setQueryData(['pagamentos-clientes'], (antigos) => {
      if (!Array.isArray(antigos)) return antigos;
      return antigos.map(p => (
        p.id === id
          ? { ...p, ...data, ...(retorno && typeof retorno === 'object' && retorno.id ? retorno : {}) }
          : p
      ));
    });
  }, [queryClient]);

  const createMutation = useMutation({
    mutationFn: (data) => base44.entities.PagamentoCliente.create(data),
    onSuccess: (novo) => {
      queryClient.setQueryData(['pagamentos-clientes'], (antigos) => (
        Array.isArray(antigos) && novo?.id ? [novo, ...antigos] : antigos
      ));
      agendarResyncPagamentos();
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, data }) => base44.entities.PagamentoCliente.update(id, data),
    onSuccess: (retorno, { id, data }) => {
      patchPagamentoNoCache(id, data, retorno);
      agendarResyncPagamentos();
    },
  });

  // Abre a confirmacao (nao exclui direto): a lixeira apagava na hora e um
  // clique errado sumia com a cobranca do cliente.
  const handleDelete = (pag) => setConfirmExcluir(pag);

  const executarExclusao = async (pag) => {
    // Soft-delete BLOQUEANTE: arquiva em vez de deletar do banco.
    // Antes usava .mutate (fire-and-forget) — se falhasse silenciosamente, o
    // registro 'voltava' depois. Agora usa mutateAsync + await + retry pra
    // garantir que a exclusao foi persistida no banco.
    const records = pag._records?.length > 0 ? pag._records : [pag];
    const validos = records.filter(rec => rec && rec.id);
    if (validos.length === 0) {
      toast.error('Erro: registro sem ID — recarregue a página');
      return;
    }
    console.log('[handleDelete] excluindo', validos.length, 'records de', pag.cliente_nome);
    toast.info(`⏳ Excluindo ${validos.length} registro(s)...`, { id: 'del-progresso', duration: 30000 });
    let ok = 0;
    let falhas = [];
    for (const rec of validos) {
      let sucesso = false;
      for (let tentativa = 1; tentativa <= 3 && !sucesso; tentativa++) {
        try {
          await updateMutation.mutateAsync({ id: rec.id, data: { arquivado: true, excluido_manual: true } });
          sucesso = true;
          ok++;
        } catch (err) {
          console.error(`[handleDelete] tentativa ${tentativa} falhou pra ${rec.id}:`, err);
          if (tentativa < 3) await new Promise(r => setTimeout(r, 800));
        }
      }
      if (!sucesso) falhas.push(rec.id);
    }
    toast.dismiss('del-progresso');
    if (falhas.length > 0) {
      toast.error(`⚠ Excluído ${ok} de ${validos.length}. ${falhas.length} falhou(ram). Tente de novo.`, { duration: 12000 });
    } else {
      toast.success(`✅ ${ok} registro(s) excluído(s) definitivamente`);
    }
  };

  const hoje = new Date();
  const inicioSemana = startOfWeek(hoje, { weekStartsOn: 1 }); // segunda-feira
  const fimSemana = endOfWeek(hoje, { weekStartsOn: 1 }); // domingo

  // Helper: verifica se registro é "efetivamente pago" (DB pago, tolerância ou placeholder)
  // SO retorna true se o ADM deu baixa real:
  // 1. status='pago'
  // 2. Pago com tolerancia R\$5 (diferenca pequena que conta como quitado)
  // NUNCA marca placeholder sem pagamento como 'pago'.
  const isEfetivamentePago = useCallback((p) => {
    const valorPago = p.valor_pago || 0;
    // Sem pagamento real NUNCA é "efetivamente pago" — assim um serviço marcado
    // pago por engano (saldo 0 sem pagamento) NÃO é auto-arquivado e some da tela.
    if (valorPago <= 0) return false;
    const saldo = (p.valor_total || 0) - valorPago;
    return p.status === 'pago' || saldo <= 5.0;   // tolerancia R$5 (diferenca pequena)
  }, []);

  // Helper: verifica se data é de semana anterior
  const isDeSemanasAnteriores = useCallback((p) => {
    const dataRef = p.data_pagamento_completo || p.data_conclusao;
    if (!dataRef) return false;
    try {
      return !isWithinInterval(parseISO(dataRef), { start: inicioSemana, end: fimSemana });
    } catch { return false; }
  }, [inicioSemana, fimSemana]);

  // Auto-arquivar pagamentos pagos de semanas anteriores ao carregar a página
  useEffect(() => {
    if (!isAdmin || autoArquivadoRef.current || pagamentos.length === 0) return;
    if (!podeRodarManutencao('arquivar')) { autoArquivadoRef.current = true; return; }

    const candidatos = pagamentos.filter(p =>
      !p.arquivado &&
      isEfetivamentePago(p) &&
      isDeSemanasAnteriores(p)
    );

    autoArquivadoRef.current = true;
    if (candidatos.length === 0) return;

    // Arquivar silenciosamente em segundo plano — TAMBEM marca excluido_manual=true
    // pra nunca mais voltar (auto-restaurador respeita essa flag)
    (async () => {
      for (const p of candidatos) {
        try { await updateMutation.mutateAsync({ id: p.id, data: { arquivado: true, excluido_manual: true } }); } catch {}
      }
    })();

  }, [pagamentos.length, isAdmin]);

  // AUTO-RESTAURAR ARQUIVADOS POR ENGANO: versoes anteriores marcavam
  // placeholders R\$1 sem pagamento como 'pagos' e os auto-arquivavam.
  // Resultado: clientes que ainda deviam sumiram. Este useEffect detecta
  // arquivados que NAO foram pagos NEM excluidos manualmente pelo ADM
  // e RESTAURA (desarquiva) automaticamente.
  const autoRestauradoRef = useRef(false);
  useEffect(() => {
    if (!isAdmin || autoRestauradoRef.current || pagamentos.length === 0) return;
    autoRestauradoRef.current = true;
    if (!podeRodarManutencao('restaurar')) return;

    const restaurar = pagamentos.filter(p => {
      if (p.arquivado !== true) return false;
      if (p.excluido_manual === true) return false; // ADM deletou intencionalmente — manter
      // Foi pago de verdade? Mantem arquivado.
      const valorPago = p.valor_pago || 0;
      const saldo = (p.valor_total || 0) - valorPago;
      const pagoDeVerdade = p.status === 'pago' || (valorPago > 0 && saldo <= 5.0);
      if (pagoDeVerdade) return false;
      // NAO restaurar placeholders (1.00 legado, 5.55 legado, 1111 atual)
      // nem dividas pequenas (< R$50) — sao lixo de bugs antigos.
      const valor = p.valor_total || 0;
      if (valor === 1111 || Math.abs(valor - 5.55) < 0.01 || valor < 50) return false;
      return true; // valor real (>=R$50, nao placeholder), arquivado = engano
    });

    // Helper: detecta valor placeholder (qualquer um dos 3 legados)
    const isValorPlaceholder = (v) => (
      v == null || v <= 0 ||
      v === 1111 ||
      Math.abs(v - 5.55) < 0.01 ||
      (v > 0 && v <= 1.0)
    );
    // MARCA placeholders ARQUIVADOS como excluido_manual pra nao reaparecerem.
    // CRITICO: SO atua em registros ja arquivados — placeholders ATIVOS (recem
    // criados pela conclusao) NUNCA podem cair aqui, senao somem da tela antes
    // do ADM precificar.
    const limparLixo = pagamentos.filter(p => {
      if (p.arquivado !== true) return false; // <-- guard essencial
      const valor = p.valor_total || 0;
      const valorPago = p.valor_pago || 0;
      return isValorPlaceholder(valor) && valorPago === 0 && p.excluido_manual !== true;
    });

    if (restaurar.length === 0 && limparLixo.length === 0) return;
    (async () => {
      let ok = 0;
      let limpos = 0;
      for (const p of restaurar) {
        try {
          await updateMutation.mutateAsync({ id: p.id, data: { arquivado: false } });
          ok++;
        } catch (err) {
          console.error('[restaurar-engano] falhou', p.id, err);
        }
      }
      for (const p of limparLixo) {
        try {
          await updateMutation.mutateAsync({ id: p.id, data: { arquivado: true, excluido_manual: true } });
          limpos++;
        } catch (err) {
          console.error('[limpar-lixo] falhou', p.id, err);
        }
      }
      const msgs = [];
      if (ok > 0) msgs.push(`✓ ${ok} cliente(s) com dívida real restaurado(s)`);
      if (limpos > 0) msgs.push(`🧹 ${limpos} placeholder(s) R$1 antigo(s) removido(s)`);
      if (msgs.length > 0) toast.success(msgs.join(' · '), { duration: 10000 });
    })();
  }, [pagamentos.length, isAdmin]);

  // AUTO-QUITAR SALDOS PEQUENOS (<= R\$5): roda 1x por sessao ao abrir a pagina.
  // Marca como pago + arquiva + excluido_manual=true. Definitivo: nao reaparecem
  // em filtros, planilhas Excel ou auto-restauradores. Sem confirm() porque o
  // ADM ja pediu que isso seja automatico.
  const autoQuitadoRef = useRef(false);
  useEffect(() => {
    if (!isAdmin || autoQuitadoRef.current || pagamentos.length === 0) return;
    autoQuitadoRef.current = true;
    if (!podeRodarManutencao('quitar-pequenos')) return;

    const pequenos = pagamentos.filter(p => {
      if (p.arquivado === true) return false; // ja arquivado, nada a fazer
      if (p.status === 'pago') return false;  // ja marcado como pago
      const valorPago = p.valor_pago || 0;
      const saldo = (p.valor_total || 0) - valorPago;
      if (saldo <= 0.01 || saldo > 5) return false; // so saldos entre R$0,01 e R$5
      if ((p.valor_total || 0) <= 0) return false;  // sem valor_total nao processa
      return true;
    });

    if (pequenos.length === 0) return;
    (async () => {
      let ok = 0;
      const agora = new Date().toISOString();
      const dataStr = format(new Date(), 'dd/MM/yyyy');
      for (const p of pequenos) {
        try {
          const saldo = (p.valor_total || 0) - (p.valor_pago || 0);
          const novoHistorico = [
            ...(p.historico_pagamentos || []),
            { valor: saldo, data: dataStr, observacao: `✓ Saldo <= R\$5 quitado automaticamente (perdoado)` },
          ];
          await updateMutation.mutateAsync({
            id: p.id,
            data: {
              valor_pago: p.valor_total,
              status: 'pago',
              historico_pagamentos: novoHistorico,
              data_pagamento_completo: agora,
              arquivado: true,
              excluido_manual: true,
            },
          });
          ok++;
        } catch (err) {
          console.error('[auto-quitar-pequenos] falhou', p.id, err);
        }
      }
      if (ok > 0) {
        toast.success(`🪙 ${ok} saldo(s) pequeno(s) (<= R$5) quitado(s) automaticamente`, { duration: 8000 });
      }
    })();
  }, [pagamentos.length, isAdmin]);

  // DESATIVADO (user pediu): o sync automatico criava PagamentoCliente para
  // qualquer Atendimento sem pagamento ao abrir a tela — gerando clientes
  // que o ADM nao queria (especialmente provenientes de Preventivas Futuras).
  // Agora apenas a CONCLUSAO de servico via Servicos.jsx cria pagamento.
  // Para recuperar atendimentos orfaos manualmente, use o botao
  // 'Sincronizar Atendimentos Orfaos' na aba Arquivo.
  useEffect(() => {
    if (true) return; // DESATIVADO — sync passou a ser manual via botao
    if (isLoading || !atendimentos.length || !pagamentos) return;
    // Aguarda pagamentos estarem carregados (evita criar duplicatas na montagem)
    const idsRegistrados = new Set(pagamentos.map(p => p.atendimento_id).filter(Boolean));
    // NAO deduplica por servico_id: o mesmo Servico pode ser atendido varias
    // vezes (datas/tipos diferentes), e cada atendimento DEVE virar 1 pagamento.
    // A protecao real contra duplicata fica por conta de:
    // - atendimento_id (idsRegistrados) — mesmo atendimento processado 2x
    // - compoundKey (cliente+tipo+data) — race no fluxo de conclusao
    // Chave composta cliente+tipo+data para casos onde servico_id e atendimento_id
    // mudam mas o pagamento e logicamente o mesmo (ex: regerar atendimento ao
    // mesmo tempo que outra aba criou um pagamento — sem essa proteção dava duplicata).
    const compoundKey = (cliente, tipo, dataRef) =>
      `${(cliente || '').trim().toLowerCase()}|${(tipo || '').trim()}|${(dataRef || '').slice(0, 10)}`;
    const compoundsRegistrados = new Set(
      pagamentos.map(p => compoundKey(p.cliente_nome, p.tipo_servico, p.data_conclusao))
    );

    const novos = atendimentos.filter(a => {
      if (idsRegistrados.has(a.id)) return false;
      if (criandoIds.current.has(a.id)) return false;
      if (deletedAtendimentoIds.current.has(a.id)) return false;
      if (isApenasTiposIgnorados(a.tipo_servico)) return false;
      const dataRef = a.data_conclusao || a.created_date;
      if (!dataRef) return false;
      // Protege contra duplicacao via compound key (cliente+tipo+data)
      if (compoundsRegistrados.has(compoundKey(a.cliente_nome, a.tipo_servico, dataRef))) return false;
      // NAO filtra por semana atual — atendimentos antigos orfaos tambem
      // devem virar PagamentoCliente. A protecao contra recriar pagamentos
      // ja arquivados/deletados fica por conta de idsRegistrados e
      // compoundsRegistrados acima.
      return true;
    });

    if (novos.length === 0) return;

    // Paraleliza criacoes: o dedup (compoundsRegistrados.add) e SINCRONO
    // e roda ANTES do dispatch de cada mutateAsync — entao paralelo e seguro.
    // Antes era for...await (sequencial); agora Promise.all (paralelo) — mais rapido.
    (async () => {
      await Promise.all(novos.map(async (a) => {
        const dataRef = a.data_conclusao || a.created_date;
        const ck = compoundKey(a.cliente_nome, a.tipo_servico, dataRef);
        if (compoundsRegistrados.has(ck)) return; // dupla checagem em caso de race
        compoundsRegistrados.add(ck);
        criandoIds.current.add(a.id);

        const nomeNormalizado = chaveIdentidadeCliente(a.cliente_nome, a.telefone);
        const telefoneLimpo = (a.telefone || '').replace(/\D/g, '');

        const candidatosDoCliente = pagamentosPorNome.get(nomeNormalizado) || [];
        const debitosAtrasados = candidatosDoCliente.filter(p => {
          const pTelefoneLimpo = (p.telefone || '').replace(/\D/g, '');
          const debitoPendente = calcularSaldo(p.valor_total, p.valor_pago);
          if (telefoneLimpo && pTelefoneLimpo && telefoneLimpo !== pTelefoneLimpo) return false;
          if (debitoPendente <= 0.01) return false;
          if (p.data_conclusao) {
            try {
              if (isWithinInterval(parseISO(p.data_conclusao), { start: inicioSemana, end: fimSemana })) return false;
            } catch {}
          }
          return true;
        });

        const debitoTotal = debitosAtrasados.reduce((sum, p) => sum + ((p.valor_total || 0) - (p.valor_pago || 0)), 0);

        // Retry ate 3 vezes (com 800ms entre tentativas) — cobre falha intermitente
        // do Base44. Sem retry, um unico timeout deixava o atendimento orfao.
        const payloadPag = {
          atendimento_id: a.id,
          servico_id: a.servico_id || '',
          cliente_nome: a.cliente_nome || '',
          telefone: a.telefone || '',
          tipo_servico: a.tipo_servico || '',
          data_conclusao: a.data_conclusao || a.created_date,
          valor_total: debitoTotal > 0 ? debitoTotal : 0,
          valor_pago: 0,
          status: 'pendente',
          equipe_nome: a.equipe_nome || '',
          historico_pagamentos: debitoTotal > 0 ? [{
            valor: debitoTotal,
            data: format(new Date(), 'dd/MM/yyyy HH:mm'),
            observacao: '🔗 Débitos anteriores consolidados',
            consolidado: true
          }] : [],
        };
        const tentarCriarPag = async (tentativa = 1) => {
          try {
            return await createMutation.mutateAsync(payloadPag);
          } catch (err) {
            if (tentativa < 3) {
              console.warn(`[Pagamento.create] tentativa ${tentativa} falhou pro atendimento ${a.id}, retry em 800ms...`, err?.message);
              await new Promise(r => setTimeout(r, 800));
              return tentarCriarPag(tentativa + 1);
            }
            throw err;
          }
        };
        try {
          await tentarCriarPag();
        } catch (err) {
          console.error('Falha ao criar PagamentoCliente do atendimento (apos 3 tentativas)', a.id, err);
          criandoIds.current.delete(a.id);
        }
      }));
    })();
  }, [atendimentos, isLoading, pagamentos.length]);

  // Lista de servicos orfaos: tem comissao gerada mas sem PagamentoCliente.
  // Usado pelo modal de Diagnostico e pela Camada 4 de auto-sync.
  const servicosOrfaos = useMemo(() => {
    // AUTORIDADE = o proprio Servico concluido. Todo servico concluido que NAO
    // seja "ver defeito" deve ter um PagamentoCliente. Antes exigiamos que o
    // servico tambem tivesse comissao (LancamentoFinanceiro) para ser detectado
    // como faltante — isso escondia servicos concluidos SEM comissao
    // (gerar_comissao=false, sem equipe, ou valor=0) que falharam no Passo 4 e
    // nunca apareciam aqui. Agora detectamos por servico concluido, com ou sem
    // comissao.
    if (!isAdmin || !servicosConcluidos.length) return [];
    const hoje = new Date();
    const servicoIdsComPagamento = new Set(
      pagamentos.map(p => p.servico_id).filter(Boolean)
    );
    const servicoIdsComAtendimento = new Set(
      atendimentos.map(a => a.servico_id).filter(Boolean)
    );
    // Rede de segurança: pagamentos JÁ PAGOS indexados por cliente+tipo+dia.
    // Cobre o caso do pagamento pago que perdeu o vínculo por servico_id —
    // sem isto o serviço parecia órfão e uma segunda cobrança era criada.
    const chavePagos = new Set(
      pagamentos
        .filter(p => {
          const vp = p.valor_pago || 0;
          const saldo = (p.valor_total || 0) - vp;
          return p.status === 'pago' || (vp > 0 && saldo <= 5.0);
        })
        .map(p => `${(p.cliente_nome || '').trim().toLowerCase()}|${(p.tipo_servico || '').trim()}|${(p.data_conclusao || '').slice(0, 10)}`)
    );
    const atendimentoIdsComPagamento = new Set(
      pagamentos.map(p => p.atendimento_id).filter(Boolean)
    );
    return servicosConcluidos.filter(s => {
      if (!s.id) return false;
      // Ja tem PagamentoCliente (ativo, arquivado OU excluido pelo ADM) — o set
      // inclui todos os pagamentos, entao a exclusao manual do ADM e respeitada.
      if (servicoIdsComPagamento.has(s.id)) return false;
      // Vínculo pelo atendimento do serviço (pagamento sem servico_id)
      const atendDoServico = atendimentos.find(a => a.servico_id === s.id);
      if (atendDoServico && atendimentoIdsComPagamento.has(atendDoServico.id)) return false;
      // Já existe pagamento PAGO equivalente → não recriar (evita cobrar 2x)
      const chaveS = `${(s.cliente_nome || '').trim().toLowerCase()}|${(s.tipo_servico || '').trim()}|${(s.data_conclusao || s.data_programada || '').slice(0, 10)}`;
      if (chavePagos.has(chaveS)) return false;
      if (isApenasTiposIgnorados(s.tipo_servico)) return false;
      const dataRef = s.data_conclusao || s.data_programada || s.updated_date;
      if (!dataRef) return false;
      try {
        const dias = differenceInDays(hoje, parseISO(dataRef));
        return dias >= 0 && dias <= 60;
      } catch { return false; }
    }).map(s => ({
      ...s,
      _temAtendimento: servicoIdsComAtendimento.has(s.id),
      _diasAtras: (() => {
        try {
          const d = parseISO(s.data_conclusao || s.data_programada || s.updated_date);
          return differenceInDays(hoje, d);
        } catch { return null; }
      })(),
      _comissoes: lancamentosFinanceirosTodos.filter(l => l.servico_id === s.id),
    }));
  }, [isAdmin, lancamentosFinanceirosTodos, servicosConcluidos, pagamentos, atendimentos]);

  const handleSincronizarOrfaos = async (lista) => {
    if (!lista || lista.length === 0) return;
    setDiagSincronizando(true);
    let criados = 0;
    let falhas = 0;
    for (const s of lista) {
      try {
        let atendimentoId;
        if (s._temAtendimento) {
          const at = atendimentos.find(a => a.servico_id === s.id);
          atendimentoId = at?.id;
        } else {
          const novoAtendimento = await base44.entities.Atendimento.create({
            servico_id: s.id,
            os_numero: s.os_numero || '',
            cliente_nome: s.cliente_nome,
            cpf: s.cpf || '',
            telefone: s.telefone || '',
            endereco: s.endereco || '',
            latitude: s.latitude || null,
            longitude: s.longitude || null,
            data_atendimento: s.data_programada,
            horario: s.horario || '',
            dia_semana: s.dia_semana || '',
            tipo_servico: s.tipo_servico,
            descricao: s.descricao || '',
            valor: s.valor || 0,
            observacoes_conclusao: s.observacoes_conclusao || '',
            equipe_id: s.equipe_id || '',
            equipe_nome: s.equipe_nome || '',
            usuario_conclusao: s.usuario_atualizacao_status || '',
            data_conclusao: s.data_conclusao || new Date().toISOString(),
            google_maps_link: s.google_maps_link || '',
            detalhes: JSON.stringify({ auto_sincronizado: true, motivo: 'Diagnostico manual' }),
          });
          atendimentoId = novoAtendimento?.id;
        }
        // SEMPRE 0 (sem preço) — ADM precifica manualmente em Pagamentos de Clientes.
        await base44.entities.PagamentoCliente.create({
          atendimento_id: atendimentoId || '',
          servico_id: s.id,
          cliente_nome: s.cliente_nome || '',
          telefone: s.telefone || '',
          tipo_servico: s.tipo_servico || '',
          data_conclusao: s.data_conclusao || s.data_programada,
          valor_total: 0,
          valor_pago: 0,
          status: 'pendente',
          equipe_nome: s.equipe_nome || '',
          historico_pagamentos: [],
        });
        criados++;
      } catch (err) {
        console.error('[diagnostico-sync] falha em servico', s.id, err);
        falhas++;
      }
    }
    // ===== Comissoes dos tecnicos =====
    //
    // Estes servicos ficaram orfaos porque a conclusao quebrou no meio — e
    // quando ela quebra antes do Passo 3, o tecnico fica sem comissao junto
    // com a cobranca. Criar so a cobranca aqui resolvia metade do estrago e
    // deixava o tecnico sem receber, que foi o caso do Alef.
    //
    // Usa a MESMA deteccao e a MESMA gravacao do botao "Comissoes faltantes",
    // para o valor nao depender de por qual tela o ADM passou.
    let comissoesCriadas = 0;
    try {
      const [tecFins, usuarios, tipos, lancs, pagsAgora] = await Promise.all([
        listAll('TecnicoFinanceiro'),
        listAll('User').catch(() => []),
        listAll('TipoServicoValor').catch(() => []),
        listAll('LancamentoFinanceiro'),
        listAll('PagamentoCliente').catch(() => []),
      ]);
      const faltantes = detectarComissoesFaltantes({
        servicos: lista,
        lancamentos: lancs,
        pagamentos: pagsAgora,
        tecFins, usuarios, tipos,
        diasJanela: 3650,
        // Sem carencia: o ADM acabou de pedir a sincronizacao destes
        // servicos, entao nao ha conclusao "em andamento" para esperar.
        carenciaMinutos: 0,
      });
      for (const item of faltantes) {
        try {
          const r = await lancarComissaoDoServico({
            servico: item.servico,
            comissao: item.comissao,
            destinos: item.destinos,
            valorBase: item.valorBase,
            usuarioEmail: user?.email || '',
            observacao: 'Comissao lancada junto com a sincronizacao da cobranca faltante.',
          });
          comissoesCriadas += r.criados;
        } catch (errCom) {
          console.error('[sync-orfaos] comissao falhou no servico', item.servico.id, errCom);
        }
      }
    } catch (errCom) {
      console.error('[sync-orfaos] nao consegui lancar comissoes:', errCom);
    }

    setDiagSincronizando(false);
    queryClient.invalidateQueries({ queryKey: ['pagamentos-clientes'] });
    queryClient.invalidateQueries({ queryKey: ['atendimentos-pag'] });
    queryClient.invalidateQueries({ queryKey: ['servicos-concluidos-pag'] });
    queryClient.invalidateQueries({ queryKey: ['lancamentos'] });
    queryClient.invalidateQueries({ queryKey: ['lancamentosFinanceiros'] });
    queryClient.invalidateQueries({ queryKey: ['tecnicos'] });
    queryClient.invalidateQueries({ queryKey: ['minhasComissoes'] });
    // Remove ids notificados (foram resolvidos) — assim se sumirem de novo
    // no futuro, geram nova notificacao
    try {
      const notif = new Set(JSON.parse(localStorage.getItem('pag_alertas_notificados') || '[]'));
      lista.forEach(s => notif.delete(s.id));
      localStorage.setItem('pag_alertas_notificados', JSON.stringify([...notif]));
    } catch {}
    if (criados > 0) toast.success(`✓ ${criados} pagamento(s) criado(s)`);
    if (comissoesCriadas > 0) toast.success(`💰 ${comissoesCriadas} comissão(ões) lançada(s) aos técnicos`);
    if (falhas > 0) toast.error(`⚠ ${falhas} falha(s) — recarregue para retentar`);
    setDiagModalOpen(false);
  };

  // ALERTA AUTOMATICO: Notifica ADMs quando detecta servicos que SUMIRAM
  // de Pagamentos de Clientes sem confirmacao de pagamento nem exclusao manual.
  // Regra do negocio: nenhum servico concluido pode sumir indevidamente.
  // Servicos legitimamente fora de Pagamentos:
  //   1. Pago (status=pago)
  //   2. Excluido manualmente pelo ADM (arquivado=true && excluido_manual=true)
  // Qualquer outro caso = inconsistencia → notifica todos os ADMs.
  const ALERTAS_NOTIF_KEY = 'pag_alertas_notificados';
  useEffect(() => {
    if (!isAdmin) return;
    if (isLoading) return;
    if (!servicosOrfaos.length) return;
    if (!usuarios.length) return;

    // Carrega lista de servico_ids ja notificados (evita spam)
    let jaNotificados = new Set();
    try {
      jaNotificados = new Set(JSON.parse(localStorage.getItem(ALERTAS_NOTIF_KEY) || '[]'));
    } catch {}

    const novos = servicosOrfaos.filter(s => !jaNotificados.has(s.id));
    if (novos.length === 0) return;

    (async () => {
      const admins = usuarios.filter(u => u?.role === 'admin' && u?.email);
      if (admins.length === 0) return;
      try {
        // Cria 1 notificacao por ADM, agregando os novos sumidos
        const nomesClientes = [...new Set(novos.map(s => s.cliente_nome || 'cliente'))].slice(0, 5);
        const extras = novos.length - nomesClientes.length;
        const lista = nomesClientes.join(', ') + (extras > 0 ? ` e mais ${extras}` : '');
        await Promise.all(admins.map(adm =>
          base44.entities.Notificacao.create({
            usuario_email: adm.email,
            tipo: 'pagamento_agendado',
            titulo: `⚠ ${novos.length} servico(s) sumiram de Pagamentos`,
            mensagem: `Detectado: ${novos.length} servico(s) concluido(s) SEM PagamentoCliente. Clientes: ${lista}. Abra Pagamentos de Clientes > Verificar faltantes para investigar.`,
            atendimento_id: novos[0]?.id || '',
            cliente_nome: novos[0]?.cliente_nome || '',
            lida: false,
          }).catch(err => console.error('[alerta-sumico] falha em ADM', adm.email, err))
        ));
        // Salva ids notificados pra nao gerar duplicata
        novos.forEach(s => jaNotificados.add(s.id));
        try { localStorage.setItem(ALERTAS_NOTIF_KEY, JSON.stringify([...jaNotificados])); } catch {}
        queryClient.invalidateQueries({ queryKey: ['notificacoes'] });
      } catch (err) {
        console.error('[alerta-sumico] erro geral:', err);
      }
    })();
  }, [isAdmin, isLoading, servicosOrfaos, usuarios, queryClient]);

  // CAMADA 4 — Verificacao defensiva usando LancamentoFinanceiro como autoridade.
  // Se o tecnico recebeu comissao por um servico, esse servico DEVE ter
  // PagamentoCliente. Detecta servico_ids com comissao gerada mas sem pagamento
  // correspondente e cria o que faltar (Atendimento + PagamentoCliente).
  // Limitado a servicos dos ultimos 60 dias.
  //
  // Agora MANUAL: o usuario clica no botao "🔍 Verificar faltantes" no header
  // para inspecionar a lista e depois clicar em "Sincronizar todos". Antes
  // rodava automatico ao abrir a pagina, mas isso escondia o que estava sendo
  // criado. Agora o admin tem total controle.
  const camada4SincronizandoRef = useRef(false);
   
  useEffect(() => {
    if (true) return; // DESATIVADO — fluxo agora e manual via modal de Diagnostico
    if (!isAdmin) return;
    if (isLoading) return;
    if (!lancamentosFinanceirosTodos.length) return;
    if (!servicosConcluidos.length) return;
    if (camada4SincronizandoRef.current) return;

    const hoje = new Date();
    // Set de servico_ids que aparecem em LancamentoFinanceiro (autoridade)
    const servicoIdsComComissao = new Set(
      lancamentosFinanceirosTodos.map(l => l.servico_id).filter(Boolean)
    );
    // Sets de cobertura atual
    const servicoIdsComPagamento = new Set(
      pagamentos.map(p => p.servico_id).filter(Boolean)
    );
    const servicoIdsComAtendimento = new Set(
      atendimentos.map(a => a.servico_id).filter(Boolean)
    );

    // Servicos orfaos: tem comissao mas NAO tem pagamento
    const orfaos = servicosConcluidos.filter(s => {
      if (!s.id) return false;
      if (!servicoIdsComComissao.has(s.id)) return false;
      if (servicoIdsComPagamento.has(s.id)) return false;
      if (isApenasTiposIgnorados(s.tipo_servico)) return false;
      const dataRef = s.data_conclusao || s.data_programada || s.updated_date;
      if (!dataRef) return false;
      try {
        const dias = differenceInDays(hoje, parseISO(dataRef));
        return dias >= 0 && dias <= 60;
      } catch { return false; }
    });

    if (orfaos.length === 0) return;

    camada4SincronizandoRef.current = true;
    (async () => {
      let criados = 0;
      let falhas = 0;
      for (const s of orfaos) {
        try {
          // 1) Garantir Atendimento
          let atendimentoId;
          if (servicoIdsComAtendimento.has(s.id)) {
            const at = atendimentos.find(a => a.servico_id === s.id);
            atendimentoId = at?.id;
          } else {
            const novoAtendimento = await base44.entities.Atendimento.create({
              servico_id: s.id,
              os_numero: s.os_numero || '',
              cliente_nome: s.cliente_nome,
              cpf: s.cpf || '',
              telefone: s.telefone || '',
              endereco: s.endereco || '',
              latitude: s.latitude || null,
              longitude: s.longitude || null,
              data_atendimento: s.data_programada,
              horario: s.horario || '',
              dia_semana: s.dia_semana || '',
              tipo_servico: s.tipo_servico,
              descricao: s.descricao || '',
              valor: s.valor || 0,
              observacoes_conclusao: s.observacoes_conclusao || '',
              equipe_id: s.equipe_id || '',
              equipe_nome: s.equipe_nome || '',
              usuario_conclusao: s.usuario_atualizacao_status || '',
              data_conclusao: s.data_conclusao || new Date().toISOString(),
              google_maps_link: s.google_maps_link || '',
              detalhes: JSON.stringify({ auto_sincronizado: true, motivo: 'Camada 4: detectado via LancamentoFinanceiro' }),
            });
            atendimentoId = novoAtendimento?.id;
          }
          // 2) Criar PagamentoCliente — SEMPRE 0 (sem preço), ADM precifica manualmente
          await base44.entities.PagamentoCliente.create({
            atendimento_id: atendimentoId || '',
            servico_id: s.id,
            cliente_nome: s.cliente_nome || '',
            telefone: s.telefone || '',
            tipo_servico: s.tipo_servico || '',
            data_conclusao: s.data_conclusao || s.data_programada,
            valor_total: 0,
            valor_pago: 0,
            status: 'pendente',
            equipe_nome: s.equipe_nome || '',
            historico_pagamentos: [],
          });
          criados++;
        } catch (err) {
          console.error('[camada4-sync] falha em servico', s.id, err);
          falhas++;
        }
      }
      camada4SincronizandoRef.current = false;
      if (criados > 0) {
        queryClient.invalidateQueries({ queryKey: ['pagamentos-clientes'] });
        queryClient.invalidateQueries({ queryKey: ['atendimentos-pag'] });
        toast.success(`🔄 ${criados} pagamento(s) recuperado(s) via Financeiro dos Técnicos`);
      }
      if (falhas > 0) {
        toast.error(`⚠️ ${falhas} pagamento(s) falharam — recarregue a pagina para retentar`);
      }
    })();
  }, [isAdmin, isLoading, lancamentosFinanceirosTodos, servicosConcluidos, atendimentos, pagamentos, queryClient]);

  const handleSalvarPrecos = async (pag, precosGrupo) => {
    // Busca registros frescos direto do pagamentos (evita dados desatualizados de _records)
    const nomeKey = chaveIdentidadeCliente(pag.cliente_nome, pag.telefone);
    const candidatos = pagamentosPorNome.get(nomeKey) || [];
    // Exclui apenas os GENUINAMENTE pagos (com pagamento real). Registros marcados
    // 'pago' por engano (sem nenhum valor pago) PRECISAM ser precificáveis.
    const recordsFrescos = candidatos.filter(p => !((p.valor_pago || 0) > 0 && p.status === 'pago'));
    const records = recordsFrescos.length > 0 ? recordsFrescos : (pag._records || [pag]);

    let atualizados = 0;
    for (const rec of records) {
      // valor_total do registro = soma do preço unitário de cada componente.
      // Registros não tocados (componentes com preço vazio) ficam com o valor
      // atual (guard novoPreco > 0), preservando preços e pagamentos já salvos.
      const tipos = (rec.tipo_servico || '').split('+').map(s => s.trim()).filter(Boolean);
      let novoPreco = tipos.reduce((sum, t) => sum + (parseFloat((precosGrupo[t] || '').replace(',', '.')) || 0), 0);
      if (novoPreco === 0 && records.length === 1 && tipos.length === 0) {
        novoPreco = Object.values(precosGrupo).reduce((sum, v) => sum + (parseFloat((v || '').replace(',', '.')) || 0), 0);
      }
      if (novoPreco > 0) {
        const novoStatus = rec.data_pagamento_agendado ? 'agendado' : 'pendente';
        await updateMutation.mutateAsync({ id: rec.id, data: { valor_total: novoPreco, status: novoStatus } });
        atualizados++;
      }
    }
    toast.success(`💾 Preços salvos em ${atualizados} registro(s)!`);
    setPrecosSyncKey(k => k + 1);
  };

  const handleRegistrarPagamento = async (pag, valor, obs, parcelas = [], precosGrupo = {}, dataPagamentoAgendado = '', desconto = 0, divisoesTecnicos = [], metodoPagamento = '') => {
    const records = pag._records?.length > 1 ? pag._records : [pag];
    // Dinheiro na mao de tecnico (ou qualquer divisao entre tecnicos) nao passa
    // pelo caixa da empresa — a tela de Nota Fiscal ignora esses recebimentos.
    const recebidoPorTecnico = (divisoesTecnicos || []).some(d => d.tecnico_id && (d.valor || 0) > 0.01);
    let remaining = valor;
    let descontoRemaining = Math.max(0, desconto || 0);
    const dataStr = format(new Date(), "dd/MM/yyyy HH:mm");

    const calcularValorRecord = (rec) => {
      // valor_total do registro = soma do preço unitário de cada componente.
      const tipos = (rec.tipo_servico || '').split('+').map(s => s.trim()).filter(Boolean);
      const total = tipos.reduce((sum, t) => sum + (parseFloat((precosGrupo[t] || '').replace(',', '.')) || 0), 0);
      return total > 0 ? total : rec.valor_total;
    };

    const recordsAtualizados = records.map(rec => {
      const novoPreco = calcularValorRecord(rec);
      return { ...rec, valor_total: novoPreco > 0 ? novoPreco : rec.valor_total };
    });

    // Saldo total para distribuir desconto proporcionalmente entre os records
    const saldoTotalRecords = recordsAtualizados.reduce((s, r) => s + Math.max(0, calcularSaldo(r.valor_total, r.valor_pago)), 0);

    // Rastrear estado atualizado de cada record para repassar ao modal do PDF
    const recordsParaModal = recordsAtualizados.map(r => ({ ...r }));

    for (let i = 0; i < recordsAtualizados.length; i++) {
      const rec = recordsAtualizados[i];
      const recSaldo = calcularSaldo(rec.valor_total, rec.valor_pago);
      if (recSaldo <= 0.01) continue;

      // Distribui desconto proporcional ao saldo do record (ultimo absorve sobra)
      let descontoRec = 0;
      if (descontoRemaining > 0.01 && saldoTotalRecords > 0) {
        const isUltimoComSaldo = recordsAtualizados.slice(i + 1).every(r => calcularSaldo(r.valor_total, r.valor_pago) <= 0.01);
        if (isUltimoComSaldo) {
          descontoRec = Math.min(descontoRemaining, recSaldo);
        } else {
          const proporcao = recSaldo / saldoTotalRecords;
          descontoRec = Math.min(descontoRemaining, recSaldo, desconto * proporcao);
        }
        descontoRemaining = Math.max(0, descontoRemaining - descontoRec);
      }

      const novoValorTotal = (rec.valor_total || 0) - descontoRec;
      const saldoAposDesconto = recSaldo - descontoRec;
      const toPay = remaining > 0.01 ? Math.min(remaining, saldoAposDesconto) : 0;
      remaining = Math.max(0, remaining - toPay);
      const novoPago = (rec.valor_pago || 0) + toPay;

      const parcelasAgendadas = parcelas.map(p => ({
        valor: p.valor,
        data: format(new Date(p.data + 'T12:00:00'), 'dd/MM/yyyy'),
        observacao: '📅 Parcela agendada',
        agendada: true,
      }));
      const histDesconto = descontoRec > 0.01
        ? [{ valor: descontoRec, data: dataStr, observacao: '🏷️ Desconto aplicado', desconto: true }]
        : [];
      const histPagamento = toPay > 0.01
        ? [{ valor: toPay, data: dataStr, observacao: obs }]
        : [];
      const novoHistorico = [
        ...(rec.historico_pagamentos || []),
        ...histDesconto,
        ...histPagamento,
        ...parcelasAgendadas,
      ];
      const isQuitado = novoPago >= novoValorTotal - 0.01;
      const statusFinal = isQuitado ? 'pago' : (dataPagamentoAgendado ? 'agendado' : 'parcial');
      await updateMutation.mutateAsync({
        id: rec.id, data: {
          valor_total: novoValorTotal,
          valor_pago: novoPago,
          status: statusFinal,
          historico_pagamentos: novoHistorico,
          data_pagamento_completo: isQuitado ? new Date().toISOString() : undefined,
          data_pagamento_agendado: dataPagamentoAgendado || undefined,
          ...(toPay > 0.01 ? {
            metodo_pagamento: metodoPagamento || '',
            pago_direto_tecnico: recebidoPorTecnico,
          } : {}),
        },
      });
      // Atualizar snapshot para o modal com os valores já gravados
      recordsParaModal[i] = { ...rec, valor_total: novoValorTotal, valor_pago: novoPago, historico_pagamentos: novoHistorico, status: statusFinal };
    }

    if (desconto > 0.01) {
      toast.success(`✅ Pagamento registrado com desconto de ${formatCurrency(desconto)}!`);
    } else {
      toast.success('✅ Pagamento registrado!');
    }

    // Sincroniza com Financeiro: cria 1 PagamentoTecnico para cada tecnico
    // listado em divisoesTecnicos. Cada um recebe sua fatia do pagamento do
    // cliente. Reutiliza a funcao registrarPagamentoTecnico que ja debita
    // credito_pendente e atualiza credito_pago do TecnicoFinanceiro.
    const divisoesValidas = (divisoesTecnicos || []).filter(d => d.tecnico_id && (d.valor || 0) > 0.01);
    if (divisoesValidas.length > 0 && valor > 0.01) {
      // Background — UI nao espera o backend creditar os tecnicos.
      (async () => {
        const dataStr = format(new Date(), 'dd/MM/yyyy');
        const dataIso = format(new Date(), 'yyyy-MM-dd');
        const resultados = await Promise.all(divisoesValidas.map(async (div) => {
          const tec = tecnicosFinanceiros.find(t => t.tecnico_id === div.tecnico_id);
          const obsTec = `Recebido direto do cliente ${pag.cliente_nome || ''}` +
            (pag.telefone ? ` (Tel: ${pag.telefone})` : '') +
            ` em ${dataStr}` +
            (metodoPagamento ? ` via ${metodoPagamento}` : '') +
            `. Valor: ${formatCurrency(div.valor)}` +
            (divisoesValidas.length > 1 ? ` (parte de ${formatCurrency(valor)} dividido entre ${divisoesValidas.length} tecnicos)` : '');
          try {
            if (!tec) {
              throw new Error(`Tecnico nao encontrado em TecnicoFinanceiro (id: ${div.tecnico_id}).`);
            }
            const response = await base44.functions.invoke('registrarPagamentoTecnico', {
              tecnico_id: div.tecnico_id,
              valor_pago: div.valor,
              data_pagamento: dataIso,
              metodo_pagamento: metodoPagamento || 'Outro',
              observacao: obsTec,
              lancamentos_id: [],
            });
            const respData = response?.data || {};
            if (respData.error || respData.success === false) {
              throw new Error(respData.error || 'Erro desconhecido no backend');
            }
            return { ok: true, tec, valor: div.valor };
          } catch (err) {
            console.error('[PagamentosClientes] Falha ao creditar tecnico:', err);
            return { ok: false, tec, valor: div.valor, erro: err?.message };
          }
        }));
        // Refetch das queries afetadas
        queryClient.invalidateQueries({ queryKey: ['tecnicos'] });
        queryClient.invalidateQueries({ queryKey: ['pagamentos'] });
        queryClient.invalidateQueries({ queryKey: ['tecnicos-financeiro-pag'] });
        // Toasts agregados
        const sucessos = resultados.filter(r => r.ok);
        const falhas = resultados.filter(r => !r.ok);
        if (sucessos.length > 0) {
          if (sucessos.length === 1) {
            toast.success(`💰 ${formatCurrency(sucessos[0].valor)} creditado ao tecnico ${sucessos[0].tec?.tecnico_nome || ''}`);
          } else {
            const total = sucessos.reduce((s, r) => s + r.valor, 0);
            toast.success(`💰 ${formatCurrency(total)} dividido entre ${sucessos.length} tecnicos com sucesso`);
          }
        }
        if (falhas.length > 0) {
          falhas.forEach(f => {
            toast.error(`⚠ Falhou ao creditar ${f.tec?.tecnico_nome || f.tec?.tecnico_id || 'tecnico'}: ${f.erro || 'tente em Financeiro'}`, { duration: 8000 });
          });
        }
      })().catch(err => console.error('[PagamentosClientes] tarefa secundaria divisoes:', err));
    }

    // Montar pag atualizado para o PDF — usando os valores efetivamente gravados, não o snapshot antigo
    const totalPagoAtualizado = recordsParaModal.reduce((s, r) => s + (r.valor_pago || 0), 0);
    setCompartilharModal({
      ...pag,
      _records: recordsParaModal,
      valor_pago: totalPagoAtualizado,
      historico_pagamentos: recordsParaModal.flatMap(r => r.historico_pagamentos || []),
    });
  };

  const handleEditarValor = async (pag, novoValor) => {
    await updateMutation.mutateAsync({ id: pag.id, data: { valor_total: novoValor, status: 'pendente' } });
    toast.success('Valor atualizado! Status retornado para pendente.');
  };

  const handleAgendarData = async (pag, novaData) => {
    const records = pag._records?.length > 1 ? pag._records : [pag];
    for (const rec of records) {
      // Apenas agende se não estiver pago
      const saldo = calcularSaldo(rec.valor_total, rec.valor_pago);
      if (saldo > 0.01) {
        await updateMutation.mutateAsync({ id: rec.id, data: { data_pagamento_agendado: novaData, status: 'agendado' } });
      }
    }
    toast.success('📅 Data de pagamento agendada!');
  };

  // Forçar pagamento total (admin) — para casos onde valor_pago ficou ligeiramente abaixo de valor_total
  const handleMarcarPago = async (pag) => {
    const records = pag._records?.length > 0 ? pag._records : [pag];
    const agora = new Date().toISOString();
    const dataStr = format(new Date(), 'dd/MM/yyyy');
    try {
      for (const rec of records) {
        const saldoRec = calcularSaldo(rec.valor_total, rec.valor_pago);
        if (saldoRec <= 0.01) continue; // já pago, pular
        const novoHistorico = [
          ...(rec.historico_pagamentos || []),
          { valor: saldoRec, data: dataStr, observacao: '✅ Marcado como pago manualmente' },
        ];
        await updateMutation.mutateAsync({
          id: rec.id,
          data: {
            valor_pago: rec.valor_total,
            status: 'pago',
            historico_pagamentos: novoHistorico,
            data_pagamento_completo: agora,
            // Carimba como acao manual do ADM — auto-restaurador nao trara
            // de volta mesmo se a flag 'arquivado' for desativada acidentalmente
            excluido_manual: true,
          },
        });
      }
      toast.success('✅ Pagamento marcado como pago!');
    } catch {
      toast.error('Erro ao marcar como pago');
    }
  };

  const handleReverterPagamento = async (pag) => {
    const records = pag._records?.length > 0 ? pag._records : [pag];
    let reverteuAlgum = false;
    try {
      for (const rec of records) {
        const hist = rec.historico_pagamentos || [];
        // Encontra índice do ÚLTIMO pagamento real (sem flag agendada nem consolidado)
        const ultimoIdx = [...hist].map((h, i) => ({ h, i }))
          .reverse()
          .find(({ h }) => !h.agendada && !h.consolidado)?.i;
        if (ultimoIdx === undefined) continue;

        const entrada = hist[ultimoIdx];
        const novoHistorico = hist.filter((_, i) => i !== ultimoIdx);
        const novoValorPago = Math.max(0, (rec.valor_pago || 0) - (entrada.valor || 0));
        const saldoRestante = (rec.valor_total || 0) - novoValorPago;

        let novoStatus;
        if (novoValorPago <= 0.01) {
          novoStatus = rec.data_pagamento_agendado ? 'agendado' : 'pendente';
        } else if (saldoRestante <= 0.01) {
          novoStatus = 'pago';
        } else {
          novoStatus = rec.data_pagamento_agendado ? 'agendado' : 'parcial';
        }

        await updateMutation.mutateAsync({
          id: rec.id,
          data: {
            valor_pago: novoValorPago,
            status: novoStatus,
            historico_pagamentos: novoHistorico,
            data_pagamento_completo: novoStatus === 'pago' ? rec.data_pagamento_completo : null,
          },
        });
        reverteuAlgum = true;
      }
      if (reverteuAlgum) toast.success('↩ Pagamento revertido!');
      else toast.error('Nenhum pagamento encontrado para reverter.');
    } catch {
      toast.error('Erro ao reverter pagamento');
    }
  };

  // Sincroniza Atendimentos sem PagamentoCliente ATIVO. Trata 2 casos:
  // CASO A: Atendimento existe + nenhum PagamentoCliente — CRIA novo
  // CASO B: Atendimento existe + PagamentoCliente esta ARQUIVADO (com ou sem
  //         excluido_manual) — DESARQUIVA o existente
  // Foco em Atendimentos com valor > R\$5 dos ultimos 90 dias.
  const handleSincronizarAtendimentosOrfaos = async () => {
    const hoje = new Date();
    // Mapeia atendimento_id → pagamentos (lista, pra pegar arquivados tambem)
    const pagsPorAtendimento = new Map();
    pagamentos.forEach(p => {
      if (!p.atendimento_id) return;
      const arr = pagsPorAtendimento.get(p.atendimento_id) || [];
      arr.push(p);
      pagsPorAtendimento.set(p.atendimento_id, arr);
    });

    // Filtros mais conservadores pra evitar trazer lixo historico em massa:
    // - Janela de 30 dias (era 90)
    // - Valor minimo R\$ 50 (era 5) — so dividas significativas
    const aCriar = []; // Atendimentos sem nenhum PagamentoCliente
    const aDesarquivar = []; // PagamentoClientes arquivados pra restaurar
    atendimentos.forEach(a => {
      if (!a.id) return;
      const dataRef = a.data_conclusao || a.data_atendimento || a.created_date;
      if (!dataRef) return;
      try {
        const dt = parseISO(dataRef);
        const dias = Math.floor((hoje - dt) / (1000 * 60 * 60 * 24));
        if (dias < 0 || dias > 30) return; // ultimos 30 dias
      } catch { return; }
      if (isApenasTiposIgnorados(a.tipo_servico)) return;
      if ((a.valor || 0) < 50) return; // valor minimo R\$ 50

      const pags = pagsPorAtendimento.get(a.id) || [];
      const pagAtivo = pags.find(p => p.arquivado !== true);
      if (pagAtivo) return; // ja tem pag ativo, nada a fazer
      // NUNCA ressuscitar dívida JÁ PAGA. Ao dar baixa, o pagamento fica
      // pago + arquivado; sem esta guarda ele voltava para a lista como
      // dívida ativa e o cliente corria risco de ser cobrado de novo.
      // Vale tanto para desarquivar quanto para criar (um novo pagamento
      // aqui seria uma segunda cobrança do mesmo atendimento).
      const temPago = pags.some(p => {
        const valorPago = p.valor_pago || 0;
        const saldo = (p.valor_total || 0) - valorPago;
        return p.status === 'pago' || (valorPago > 0 && saldo <= 5.0);
      });
      if (temPago) return;
      // RESPEITAR EXCLUSAO MANUAL: se o ADM excluiu de proposito (excluido_manual=true),
      // NAO recriar nem desarquivar aqui. O ADM pode recuperar via botao
      // "Recuperar Dividas Arquivadas" (handleRecuperarDividas) se mudou de ideia.
      const temExcluidoManual = pags.some(p => p.excluido_manual === true);
      if (temExcluidoManual) return;
      const pagArquivado = pags.find(p => p.arquivado === true);
      if (pagArquivado) {
        aDesarquivar.push({ atendimento: a, pagamento: pagArquivado });
      } else {
        aCriar.push(a);
      }
    });

    const total = aCriar.length + aDesarquivar.length;
    if (total === 0) {
      toast.info('Nenhum atendimento sem pagamento ativo encontrado.');
      return;
    }
    const valorTotal =
      aCriar.reduce((s, a) => s + (a.valor || 0), 0) +
      aDesarquivar.reduce((s, x) => s + ((x.pagamento.valor_total || 0) - (x.pagamento.valor_pago || 0)), 0);
    const todos = [
      ...aDesarquivar.map(x => `• ${x.atendimento.cliente_nome || '?'} (${(x.atendimento.data_conclusao || '').slice(0,10)}) — R$ ${(x.pagamento.valor_total || 0).toFixed(2)} [restaurar arquivado]`),
      ...aCriar.map(a => `• ${a.cliente_nome || '?'} (${(a.data_conclusao || '').slice(0,10)}) — R$ ${(a.valor || 0).toFixed(2)} [criar novo]`),
    ].slice(0, 10).join('\n');
    const extras = total > 10 ? `\n... e mais ${total - 10}` : '';
    if (!confirm(`Recuperar ${total} pagamento(s) faltante(s)?\n\n• ${aDesarquivar.length} arquivado(s) → desarquivar\n• ${aCriar.length} órfão(s) → criar novo\n\nTotal a receber: R$ ${valorTotal.toFixed(2)}\n\n${todos}${extras}`)) return;
    try {
      let ok = 0;
      // Desarquivar primeiro (mais barato)
      for (const x of aDesarquivar) {
        try {
          await updateMutation.mutateAsync({ id: x.pagamento.id, data: { arquivado: false, excluido_manual: false } });
          ok++;
        } catch (err) {
          console.error('[sync-orfaos] desarquivar falhou', x.pagamento.id, err);
        }
      }
      // Criar novos
      for (const a of aCriar) {
        try {
          await base44.entities.PagamentoCliente.create({
            atendimento_id: a.id,
            servico_id: a.servico_id || '',
            cliente_nome: a.cliente_nome || '',
            telefone: a.telefone || '',
            tipo_servico: a.tipo_servico || '',
            data_conclusao: a.data_conclusao || a.data_atendimento || new Date().toISOString(),
            valor_total: 0, // SEMPRE 0 (sem preço) — ADM precifica manualmente
            valor_pago: 0,
            status: 'pendente',
            equipe_nome: a.equipe_nome || '',
            historico_pagamentos: [],
          });
          ok++;
        } catch (err) {
          console.error('[sync-orfaos] criar falhou', a.id, err);
        }
      }
      queryClient.invalidateQueries({ queryKey: ['pagamentos-clientes'] });
      toast.success(`✅ ${ok} pagamento(s) recuperado(s) — confira aba Pendências`, { duration: 10000 });
    } catch {
      toast.error('Erro ao sincronizar atendimentos');
    }
  };

  // Recupera dividas que foram arquivadas/excluidas por engano em versoes
  // anteriores. Pega TODOS arquivados com valor > R\$50 que NAO foram pagos,
  // INCLUINDO os com excluido_manual=true (que foram apagados pela lixeira
  // mas usuario quer reverter agora).
  const handleRecuperarDividas = async () => {
    const candidatos = pagamentos.filter(p => {
      if (p.arquivado !== true) return false;
      const valorPago = p.valor_pago || 0;
      const saldo = (p.valor_total || 0) - valorPago;
      const pagoDeVerdade = p.status === 'pago' || (valorPago > 0 && saldo <= 5.0);
      if (pagoDeVerdade) return false;
      const valor = p.valor_total || 0;
      return valor > 50;
    });
    if (candidatos.length === 0) {
      toast.info('Nenhuma dívida arquivada encontrada com valor > R$ 50.');
      return;
    }
    const totalDivida = candidatos.reduce((s, p) => s + ((p.valor_total || 0) - (p.valor_pago || 0)), 0);
    const lista = candidatos.slice(0, 8).map(p => `• ${p.cliente_nome || '?'} — R$ ${(p.valor_total || 0).toFixed(2)}`).join('\n');
    const extras = candidatos.length > 8 ? `\n... e mais ${candidatos.length - 8}` : '';
    if (!confirm(`Recuperar ${candidatos.length} dívida(s) arquivada(s)?\n\nTotal a receber: R$ ${totalDivida.toFixed(2)}\n\nClientes:\n${lista}${extras}\n\nElas voltarão pra aba Pendências.`)) return;
    try {
      let ok = 0;
      for (const p of candidatos) {
        try {
          await updateMutation.mutateAsync({ id: p.id, data: { arquivado: false, excluido_manual: false } });
          ok++;
        } catch (err) {
          console.error('[recuperar-divida] falhou', p.id, err);
        }
      }
      toast.success(`✅ ${ok} dívida(s) recuperada(s) — confira aba Pendências`);
    } catch {
      toast.error('Erro ao recuperar dívidas');
    }
  };

  // Quita PERMANENTEMENTE no banco TODOS os pagamentos com saldo <= R\$5.
  // Atua tanto em ativos quanto em arquivados — marca status='pago', zera
  // saldo, arquiva e marca excluido_manual=true. Definitivo: nao reaparecem
  // em filtros, planilhas Excel ou auto-restauracoes.
  const handleQuitarSaldosPequenos = async () => {
    const candidatos = pagamentos.filter(p => {
      const valorPago = p.valor_pago || 0;
      const saldo = (p.valor_total || 0) - valorPago;
      // Saldo positivo mas <= R\$5 (a R\$5 inclusive)
      if (saldo <= 0.01 || saldo > 5) return false;
      // Tem que ter valor_total > 0 (nao processa registros sem preco)
      if ((p.valor_total || 0) <= 0) return false;
      // Ignora ja explicitamente excluidos pelo ADM
      // (esses ja sumiram, nao precisamos remarcar)
      return true;
    });
    if (candidatos.length === 0) {
      toast.info('Nenhum pagamento com saldo entre R$ 0,01 e R$ 5,00 encontrado.');
      return;
    }
    const totalPerdoado = candidatos.reduce((s, p) => s + ((p.valor_total || 0) - (p.valor_pago || 0)), 0);
    const lista = candidatos.slice(0, 8).map(p => {
      const saldo = (p.valor_total || 0) - (p.valor_pago || 0);
      return `• ${p.cliente_nome || '?'} — saldo R$ ${saldo.toFixed(2)}`;
    }).join('\n');
    const extras = candidatos.length > 8 ? `\n... e mais ${candidatos.length - 8}` : '';
    if (!confirm(`Quitar ${candidatos.length} pagamento(s) com saldo pequeno?\n\nTotal perdoado: R$ ${totalPerdoado.toFixed(2)}\n\nClientes:\n${lista}${extras}\n\nIsso vai marcar como pago no banco, arquivar definitivamente e remover da planilha Excel. Acao NAO pode ser desfeita facilmente.`)) return;
    try {
      let ok = 0;
      const agora = new Date().toISOString();
      const dataStr = format(new Date(), 'dd/MM/yyyy');
      for (const p of candidatos) {
        try {
          const saldo = (p.valor_total || 0) - (p.valor_pago || 0);
          const novoHistorico = [
            ...(p.historico_pagamentos || []),
            { valor: saldo, data: dataStr, observacao: `✓ Saldo <= R\$5 quitado automaticamente (perdoado)` },
          ];
          await updateMutation.mutateAsync({
            id: p.id,
            data: {
              valor_pago: p.valor_total,
              status: 'pago',
              historico_pagamentos: novoHistorico,
              data_pagamento_completo: agora,
              arquivado: true,
              excluido_manual: true,
            },
          });
          ok++;
        } catch (err) {
          console.error('[quitar-pequenos] falhou', p.id, err);
        }
      }
      queryClient.invalidateQueries({ queryKey: ['pagamentos-clientes'] });
      toast.success(`✅ ${ok} saldo(s) pequeno(s) quitado(s) — R$ ${totalPerdoado.toFixed(2)} perdoado(s)`, { duration: 10000 });
    } catch {
      toast.error('Erro ao quitar saldos pequenos');
    }
  };

  const handleArquivarAntigos = async () => {
    const candidatos = pagamentos.filter(p =>
      !p.arquivado &&
      isEfetivamentePago(p) &&
      isDeSemanasAnteriores(p)
    );
    if (candidatos.length === 0) { toast.info('Nenhum pagamento anterior para arquivar.'); return; }
    if (!confirm(`Arquivar ${candidatos.length} registro(s) de semanas anteriores?\n\nEles ficarão na aba "Arquivo" e poderão ser restaurados.`)) return;
    try {
      for (const p of candidatos) {
        await updateMutation.mutateAsync({ id: p.id, data: { arquivado: true, excluido_manual: true } });
      }
      toast.success(`✅ ${candidatos.length} registros arquivados!`);
    } catch {
      toast.error('Erro ao arquivar registros');
    }
  };

  const handleDesarquivar = async (pag) => {
    const records = pag._records?.length > 0 ? pag._records : [pag];
    try {
      for (const rec of records) {
        // Limpa TAMBEM excluido_manual: sem isso o registro voltava marcado
        // como 'excluido pelo ADM' e os sincronizadores seguiam ignorando ele.
        await updateMutation.mutateAsync({ id: rec.id, data: { arquivado: false, excluido_manual: false } });
      }
      toast.success('↩ Registro restaurado!');
    } catch {
      toast.error('Erro ao restaurar registro');
    }
  };

  const pagsFiltrados = useMemo(() =>
    pagamentos.filter(p =>
      p.arquivado !== true &&
      matchClienteSearch(p.cliente_nome, p.telefone, debouncedSearch) &&
      !isApenasTiposIgnorados(p.tipo_servico)
    )
  , [pagamentos, debouncedSearch]);

  // Helper: verifica se algum pagamento real foi feito nesta semana
  const temPagamentoNaSemana = useCallback((p) => {
    return (p.historico_pagamentos || [])
      .filter(h => !h.agendada && !h.consolidado)
      .some(h => {
        const d = parseHistoricoData(h.data);
        if (!d) return false;
        try { return isWithinInterval(d, { start: inicioSemana, end: fimSemana }); }
        catch { return false; }
      });
  }, [inicioSemana, fimSemana]);

  // 1. Serviços da semana atual (todos, incluindo pagos — somem na virada)
  // EXCECAO: servicos sem preco definido (placeholder R$1, sem pagamento) FICAM
  // aqui mesmo de semanas anteriores, ate serem precificados. Ao precificar,
  // se forem de semana anterior, descem para Pendencias normalmente.
  // Um registro "ancora" a semana quando: aguarda preço, foi concluído nesta
  // semana, ou recebeu pagamento nesta semana.
  const ehRegistroDaSemana = useCallback((p) => {
    if (isValorPlaceholder(p.valor_total) && (p.valor_pago || 0) === 0) return true;
    if (p.data_conclusao) {
      try {
        if (isWithinInterval(parseISO(p.data_conclusao), { start: inicioSemana, end: fimSemana })) return true;
      } catch {}
    }
    return temPagamentoNaSemana(p);
  }, [inicioSemana, fimSemana, temPagamentoNaSemana]);

  // Débito de semana ANTERIOR ainda em aberto (não pago, fora da semana).
  const ehDebitoAnteriorEmAberto = useCallback((p) => {
    if (ehRegistroDaSemana(p)) return false;
    if (p.status === 'pago') return false;
    const valorPago = p.valor_pago || 0;
    const saldo = (p.valor_total || 0) - valorPago;
    // "pago por tolerância" (saldo <= R$5 com algum pagamento) não é débito
    if (valorPago > 0 && saldo <= 5.0) return false;
    return saldo > 0.01 || !p.valor_total;
  }, [ehRegistroDaSemana]);

  // Clientes (nome|telefone) que têm serviço nesta semana. Débitos antigos
  // desses clientes sobem para o card da semana — pedido do ADM: mesmo cliente
  // não deve ficar dividido entre "Serviços da Semana" e "Pendências".
  const chavesClientesDaSemana = useMemo(() => new Set(
    pagsFiltrados
      .filter(ehRegistroDaSemana)
      .map(p => chaveIdentidadeCliente(p.cliente_nome, p.telefone))
  ), [pagsFiltrados, ehRegistroDaSemana]);

  const pagsSemana = useMemo(() => {
    // Ordem do card Serviços da Semana (pedido do ADM): 1º aguardando preço
    // (placeholder, tratado no sort abaixo), 2º pendentes, 3º parciais,
    // 4º agendados e por último os pagos.
    // Dois cuidados: (a) o status do GRUPO nunca é 'agendado' (groupPagamentos
    // só produz pendente/parcial/pago) — "agendado" é derivado da data
    // agendada, igual ao selo da linha; (b) não usar `|| indice` porque o
    // rank 0 é falsy e jogava os pendentes para o fim da lista.
    const rankSemana = (g) => {
      if (g.status === 'pago') return 3;
      if (g.status === 'parcial') return 1;
      const temAgendamento = g.data_pagamento_agendado ||
        (g._records || []).some(r => r.data_pagamento_agendado);
      return temAgendamento ? 2 : 0; // agendado : pendente
    };
    const filtrados = pagsFiltrados.filter(p => {
      if (ehRegistroDaSemana(p)) return true;
      // Débito antigo do MESMO cliente que já aparece na semana: entra junto,
      // e o groupPagamentos funde tudo num único card.
      return ehDebitoAnteriorEmAberto(p) &&
        chavesClientesDaSemana.has(chaveIdentidadeCliente(p.cliente_nome, p.telefone));
    });
    const agrupados = groupPagamentos(filtrados);
    return agrupados
      // Serviços AGUARDANDO PREÇO ficam SEMPRE visíveis, ignorando o filtro de
      // status — não somem mesmo que o ADM filtre só "Pagos", por exemplo.
      .filter(g => grupoTemPlaceholder(g) || filtroStatus.length === 0 || filtroStatus.includes(g.status))
      .sort((a, b) => {
        // PRIORIDADE: servicos AGUARDANDO PRECO (placeholder 1111/5.55/<=1.0) aparecem
        // PRIMEIRO. Usa grupoTemPlaceholder pra cobrir mixed groups (1 placeholder + 1 pago).
        const aPlaceholder = grupoTemPlaceholder(a);
        const bPlaceholder = grupoTemPlaceholder(b);
        if (aPlaceholder !== bPlaceholder) return aPlaceholder ? -1 : 1;
        // Depois, ordena por status (pendente/parcial/agendado/pago)
        return rankSemana(a) - rankSemana(b);
      });
  }, [pagsFiltrados, ehRegistroDaSemana, ehDebitoAnteriorEmAberto, chavesClientesDaSemana, filtroStatus]);

  // 2. PENDÊNCIAS: débitos de semanas ANTERIORES de clientes que NÃO têm
  //    serviço nesta semana (os que têm sobem para o card da semana).
  //    Exclui PLACEHOLDERS (sem preço) — esses ficam em "Serviços da Semana".
  const pagsPendencias = useMemo(() => {
    const filtrados = pagsFiltrados
      .filter(p => ehDebitoAnteriorEmAberto(p) &&
        !chavesClientesDaSemana.has(chaveIdentidadeCliente(p.cliente_nome, p.telefone)))
      .sort((a, b) => {
        const prioridade = { agendado: 0, parcial: 1, pendente: 2 };
        const pa = prioridade[a.status] ?? 3;
        const pb = prioridade[b.status] ?? 3;
        if (pa !== pb) return pa - pb;
        const da = a.data_pagamento_agendado ? new Date(a.data_pagamento_agendado) : (a.data_conclusao ? new Date(a.data_conclusao) : new Date(0));
        const db = b.data_pagamento_agendado ? new Date(b.data_pagamento_agendado) : (b.data_conclusao ? new Date(b.data_conclusao) : new Date(0));
        return da - db;
      });
    return groupPagamentos(filtrados)
      .filter(g => filtroStatus.length === 0 || filtroStatus.includes(g.status));
  }, [pagsFiltrados, ehDebitoAnteriorEmAberto, chavesClientesDaSemana, filtroStatus]);

  const pagsArquivados = useMemo(() =>
    pagamentos
      // Inclui os excluidos pela lixeira (excluido_manual): eram invisiveis
      // aqui, entao um registro apagado por engano nao tinha como ser achado
      // nem restaurado pela interface.
      .filter(p => p.arquivado === true)
      .sort((a, b) => new Date(b.data_conclusao || 0) - new Date(a.data_conclusao || 0)),
  [pagamentos]);

  const pagsRelatorio = useMemo(() => {
    let inicio, fim;
    if (relFiltro === 'semana') { inicio = inicioSemana; fim = fimSemana; }
    else if (relFiltro === 'mes') { inicio = startOfMonth(hoje); fim = endOfMonth(hoje); }
    else if (relFiltro === 'personalizado' && relDataInicio && relDataFim) {
      inicio = new Date(relDataInicio); fim = new Date(relDataFim + 'T23:59:59');
    }
    return pagamentos.filter(p => {
      const matchCliente = matchClienteSearch(p.cliente_nome, p.telefone, relCliente);
      let matchData = true;
      if (inicio && fim && p.data_conclusao) {
        try { matchData = isWithinInterval(parseISO(p.data_conclusao), { start: inicio, end: fim }); }
        catch { matchData = false; }
      }
      return matchCliente && matchData;
    });
  }, [pagamentos, relFiltro, relDataInicio, relDataFim, relCliente, inicioSemana, fimSemana]);

  // Faturado exclui serviços sem preço (placeholder/aguardando) — só conta o que foi precificado.
  const totalSemana = pagsSemana.reduce((s, p) => s + (isValorPlaceholder(p.valor_total) ? 0 : (p.valor_total || 0)), 0);
  const totalPendencias = pagsPendencias.reduce((s, p) => s + Math.max(0, (p.valor_total || 0) - (p.valor_pago || 0)), 0);

  // Auto-abrir o modal "Definir Preços" quando vier via Dashboard com ?highlight=sempreco.
  // Procura o primeiro grupo (semana ou pendencias) que tenha algum record com
  // valor_total <= 1 (placeholder de precificacao pendente).
  useEffect(() => {
    if (!isAdmin) return;
    const params = new URLSearchParams(location.search);
    if (params.get('highlight') !== 'sempreco') return;
    if (isLoading) return; // espera carregar pagamentos
    if (precosModal) return; // ja esta aberto

    const temPlaceholder = (g) => {
      const records = (g._records && g._records.length > 0) ? g._records : [g];
      return records.some(r => (r.valor_total || 0) <= 1.0);
    };
    const todos = [...pagsSemana, ...pagsPendencias];
    const alvo = todos.find(temPlaceholder);
    if (alvo) {
      setPrecosModal(enriquecerTipoServico(alvo));
    } else {
      toast.info('Nenhum servico aguardando precificacao no momento.');
    }
    // Limpa o query param para nao reabrir ao re-renderizar
    navigate(location.pathname, { replace: true });
   
  }, [isLoading, location.search]);


  // Helper: calcula RECEBIDO em um intervalo qualquer baseado na DATA REAL
  // do recebimento (historico_pagamentos). Antes a versao "mes" usava
  // data_conclusao do servico — isso fazia "Recebido Mes" ser MENOR que
  // "Recebido Sem.", pois recebimentos de divida antiga (servico concluido
  // antes do mes) entravam na semana mas nao no mes.
  const calcularRecebidoNoIntervalo = useCallback((inicio, fim) => {
    const isNoIntervalo = (d) => {
      try { return d && isWithinInterval(d, { start: inicio, end: fim }); }
      catch { return false; }
    };
    let total = 0;
    const contabilizados = new Set();
    pagamentos.forEach(p => {
      const hist = (p.historico_pagamentos || []).filter(h => !h.agendada && !h.consolidado);
      if (hist.length > 0) {
        hist.forEach(h => {
          const d = parseHistoricoData(h.data);
          if (isNoIntervalo(d)) total += h.valor || 0;
        });
      } else if ((p.valor_pago || 0) > 0) {
        // Fallback: sem historico, usa data_pagamento_completo ou updated_date
        const dataRef = p.data_pagamento_completo || p.updated_date;
        let d = null;
        try { d = dataRef ? parseISO(dataRef) : null; } catch {}
        if (isNoIntervalo(d) && !contabilizados.has(p.id)) {
          total += p.valor_pago || 0;
          contabilizados.add(p.id);
        }
      }
    });
    return total;
  }, [pagamentos]);

  // Recebido na SEMANA: data real do recebimento dentro da semana atual
  const totalPagoSemana = useMemo(
    () => calcularRecebidoNoIntervalo(inicioSemana, fimSemana),
    [calcularRecebidoNoIntervalo, inicioSemana, fimSemana]
  );

  // Faturado/Recebido do MES atual.
  // FATURADO = serviços CONCLUIDOS no mes (data_conclusao no mes)
  // RECEBIDO = pagamentos REAIS recebidos no mes (mesma logica da semana)
  const inicioMes = startOfMonth(hoje);
  const fimMes = endOfMonth(hoje);
  const pagsMes = useMemo(() => pagamentos.filter(p => {
    if (!p.data_conclusao) return false;
    try { return isWithinInterval(parseISO(p.data_conclusao), { start: inicioMes, end: fimMes }); }
    catch { return false; }
  }), [pagamentos, inicioMes, fimMes]);
  const totalMes = pagsMes.reduce((s, p) => s + (isValorPlaceholder(p.valor_total) ? 0 : (p.valor_total || 0)), 0);
  const totalPagoMes = useMemo(
    () => calcularRecebidoNoIntervalo(inicioMes, fimMes),
    [calcularRecebidoNoIntervalo, inicioMes, fimMes]
  );

  // Mes anterior — para comparativo (mesma logica)
  const inicioMesAnterior = startOfMonth(subMonths(hoje, 1));
  const fimMesAnterior = endOfMonth(subMonths(hoje, 1));
  const pagsMesAnterior = useMemo(() => pagamentos.filter(p => {
    if (!p.data_conclusao) return false;
    try { return isWithinInterval(parseISO(p.data_conclusao), { start: inicioMesAnterior, end: fimMesAnterior }); }
    catch { return false; }
  }), [pagamentos, inicioMesAnterior, fimMesAnterior]);
  const totalMesAnterior = pagsMesAnterior.reduce((s, p) => s + (isValorPlaceholder(p.valor_total) ? 0 : (p.valor_total || 0)), 0);
  const totalPagoMesAnterior = useMemo(
    () => calcularRecebidoNoIntervalo(inicioMesAnterior, fimMesAnterior),
    [calcularRecebidoNoIntervalo, inicioMesAnterior, fimMesAnterior]
  );
  const totalRel = pagsRelatorio.reduce((s, p) => s + (isValorPlaceholder(p.valor_total) ? 0 : (p.valor_total || 0)), 0);
  const totalPagoRel = pagsRelatorio.reduce((s, p) => s + (p.valor_pago || 0), 0);

  const abas = [
    { key: 'semana', label: 'Semana Atual', count: pagsSemana.length + pagsPendencias.length },
    { key: 'arquivo', label: '📦 Arquivo', count: pagsArquivados.length > 0 ? pagsArquivados.length : null },
    { key: 'relatorio', label: 'Histórico / Relatórios', count: null },
  ];



  if (!isAdmin) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen">
        <div className="text-center">
          <h1 className="text-2xl font-bold text-gray-800 mb-2">Acesso Negado</h1>
          <p className="text-gray-500">Esta página é restrita a administradores.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Toggle Pagamentos | Despesas */}
      <div className="flex items-center justify-end gap-2">
        <Button
          onClick={() => setViewModeRoot('pagamentos')}
          size="sm"
          className={`h-9 text-sm rounded-xl gap-2 ${
            viewModeRoot === 'pagamentos'
              ? 'bg-blue-600 text-white hover:bg-blue-700'
              : 'bg-white border border-gray-200 text-gray-600 hover:bg-gray-50'
          }`}
        >
          <DollarSign className="w-4 h-4" /> Pagamentos
        </Button>
        <Button
          onClick={() => setViewModeRoot('despesas')}
          size="sm"
          className={`h-9 text-sm rounded-xl gap-2 ${
            viewModeRoot === 'despesas'
              ? 'bg-red-600 text-white hover:bg-red-700'
              : 'bg-white border border-gray-200 text-gray-600 hover:bg-gray-50'
          }`}
        >
          <Receipt className="w-4 h-4" /> Despesas
        </Button>
      </div>

      {viewModeRoot === 'despesas' ? (
        <DespesasView />
      ) : (
      <>
      {/* Header com resumo */}
      <div className="relative overflow-hidden rounded-2xl p-4 sm:p-5 border border-white/10 bg-gradient-to-br from-[#1e3a8a] via-[#1d4ed8] to-[#0c4a6e] shadow-xl shadow-blue-950/40">
        <div className="pointer-events-none absolute -top-16 -right-10 w-56 h-56 rounded-full bg-cyan-400/15 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-20 -left-10 w-56 h-56 rounded-full bg-sky-500/10 blur-3xl" />
        <div className="relative flex flex-col gap-4">
          <div className="flex items-start justify-between flex-wrap gap-2">
            <div>
              <h1 className="font-display text-lg sm:text-2xl font-bold text-white tracking-tight">Pagamentos dos Clientes</h1>
              <p className="text-blue-200/80 text-xs sm:text-sm mt-1 flex items-center gap-1.5 flex-wrap">
                <Calendar className="w-4 h-4 flex-shrink-0" />
                <span>Semana: {format(inicioSemana, "dd/MM", { locale: ptBR })} – {format(fimSemana, "dd/MM/yyyy", { locale: ptBR })}</span>
              </p>
            </div>
            {isAdmin && (
              <button
                onClick={() => setDiagModalOpen(true)}
                className={`text-xs font-semibold px-3 py-1.5 rounded-lg flex items-center gap-1.5 transition-colors ${
                  servicosOrfaos.length > 0
                    ? 'bg-amber-500/20 text-amber-200 hover:bg-amber-500/30 border border-amber-400/40 animate-pulse'
                    : 'bg-white/10 text-blue-200 hover:bg-white/20'
                }`}
                title="Verifica servicos com comissao gerada mas sem PagamentoCliente"
              >
                🔍 Verificar faltantes
                {servicosOrfaos.length > 0 && (
                  <span className="bg-amber-500 text-amber-950 text-[10px] font-bold px-1.5 py-0.5 rounded-full">
                    {servicosOrfaos.length}
                  </span>
                )}
              </button>
            )}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 sm:gap-3">
            <div className="bg-white/10 hover:bg-white/[0.16] rounded-xl px-2 sm:px-3 py-2.5 text-center border border-white/10 shadow-sm transition-all duration-200 hover:-translate-y-0.5">
              <p className="font-display text-white font-bold text-sm sm:text-lg tracking-tight">{formatCurrency(totalMes).replace('R$', '').trim()}</p>
              <p className="text-blue-200 text-xs">Faturado Mês</p>
            </div>
            <div className="bg-green-500/20 hover:bg-green-500/25 rounded-xl px-2 sm:px-3 py-2.5 text-center border border-green-400/20 shadow-sm transition-all duration-200 hover:-translate-y-0.5">
              <p className="font-display text-green-300 font-bold text-sm sm:text-lg tracking-tight">{formatCurrency(totalPagoMes).replace('R$', '').trim()}</p>
              <p className="text-blue-200 text-xs">Recebido Mês</p>
            </div>
            <div className="bg-white/10 hover:bg-white/[0.16] rounded-xl px-2 sm:px-3 py-2.5 text-center border border-white/10 shadow-sm transition-all duration-200 hover:-translate-y-0.5">
              <p className="font-display text-white font-bold text-sm sm:text-lg tracking-tight">{formatCurrency(totalSemana).replace('R$', '').trim()}</p>
              <p className="text-blue-200 text-xs">Faturado Sem.</p>
            </div>
            <div className="bg-green-500/20 hover:bg-green-500/25 rounded-xl px-2 sm:px-3 py-2.5 text-center border border-green-400/20 shadow-sm transition-all duration-200 hover:-translate-y-0.5">
              <p className="font-display text-green-300 font-bold text-sm sm:text-lg tracking-tight">{formatCurrency(totalPagoSemana).replace('R$', '').trim()}</p>
              <p className="text-blue-200 text-xs">Recebido Sem.</p>
            </div>
            {/* Comparativo do mes anterior */}
            <div className="bg-white/5 hover:bg-white/10 rounded-xl px-2 sm:px-3 py-2.5 text-center border border-white/10 shadow-sm transition-all duration-200 hover:-translate-y-0.5">
              <p className="font-display text-gray-200 font-bold text-sm sm:text-lg tracking-tight">{formatCurrency(totalMesAnterior).replace('R$', '').trim()}</p>
              <p className="text-blue-300/80 text-[10px] sm:text-xs">Faturado Mês Ant.</p>
            </div>
            <div className="bg-emerald-500/10 hover:bg-emerald-500/15 rounded-xl px-2 sm:px-3 py-2.5 text-center border border-emerald-500/20 shadow-sm transition-all duration-200 hover:-translate-y-0.5">
              <p className="font-display text-emerald-200 font-bold text-sm sm:text-lg tracking-tight">{formatCurrency(totalPagoMesAnterior).replace('R$', '').trim()}</p>
              <p className="text-blue-300/80 text-[10px] sm:text-xs">Recebido Mês Ant.</p>
            </div>
          </div>
        </div>
      </div>

      {/* Busca + Abas */}
      <div className="flex flex-col gap-3">
        <div className="relative w-full">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
          <Input placeholder="Buscar cliente..." value={searchTerm} onChange={e => setSearchTerm(e.target.value)} className="pl-9 h-10 bg-white border-gray-200 w-full" />
          {searchTerm && <button onClick={() => setSearchTerm('')} className="absolute right-3 top-1/2 -translate-y-1/2"><X className="w-4 h-4 text-gray-400" /></button>}
        </div>
        <div className="flex flex-wrap gap-2 items-center justify-between">
          {/* Filtros de status — controlam a visualização */}
          <div className="flex flex-wrap gap-1.5 items-center">
            <span className="text-xs font-semibold text-gray-500 mr-1">Filtrar:</span>
            {[
              { key: 'pendente', label: 'Pendentes', color: 'text-red-700 bg-red-50 border-red-200' },
              { key: 'parcial',  label: 'Parcial',   color: 'text-amber-700 bg-amber-50 border-amber-200' },
              { key: 'agendado', label: 'Agendados', color: 'text-purple-700 bg-purple-50 border-purple-200' },
              { key: 'pago',     label: 'Pagos',     color: 'text-green-700 bg-green-50 border-green-200' },
            ].map(({ key, label, color }) => {
              const ativo = filtroStatus.includes(key);
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => toggleFiltroStatus(key)}
                  className={`flex items-center gap-1.5 h-8 px-2.5 rounded-lg border text-xs font-semibold transition-all ${ativo ? color : 'text-gray-400 bg-white border-gray-200 hover:border-gray-300'}`}
                >
                  <span className={`w-3.5 h-3.5 rounded border-2 flex items-center justify-center flex-shrink-0 transition-all ${
                    ativo ? 'border-current bg-current' : 'border-gray-300'
                  }`}>
                    {ativo && <X className="w-2 h-2 text-white" />}
                  </span>
                  {label}
                </button>
              );
            })}
          </div>
          {/* Botões de exportação agrupados */}
          <div className="flex gap-2">
            {isAdmin && (
              <Button onClick={() => setAbrirRelatorio(true)} variant="outline" className="gap-1.5 h-8 text-xs px-3">
                📄 PDF
              </Button>
            )}
            {isAdmin && (
              <BotaoGerarRelatorioCobranca className="h-8 text-xs px-3" />
            )}
            <Button onClick={handleExportarExcel} disabled={filtroStatus.length === 0} className="gap-1.5 h-8 text-xs px-3 rounded-lg" style={{ backgroundColor: '#22c55e', color: '#fff' }}>
              📅 Excel
            </Button>
          </div>
        </div>
        <div className="flex border border-gray-200 rounded-xl overflow-hidden bg-white shadow-sm">
          {abas.map(a => (
            <button key={a.key} onClick={() => setAbaAtiva(a.key)}
              className={`flex-1 px-2 sm:px-4 py-2.5 text-xs sm:text-sm font-semibold flex items-center justify-center gap-1 sm:gap-2 transition-colors ${abaAtiva === a.key ? 'text-white' : 'text-gray-500 hover:bg-gray-50'}`}
              style={abaAtiva === a.key ? { backgroundColor: '#1e3a8a' } : {}}>
              <span className="truncate">{a.label}</span>
              {a.count !== null && (
                <span className={`text-xs px-1 sm:px-1.5 py-0.5 rounded-full font-bold flex-shrink-0 ${abaAtiva === a.key ? 'bg-white/20 text-white' : 'bg-gray-100 text-gray-600'}`}>
                  {a.count}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Aba: Semana Atual */}
      {abaAtiva === 'semana' && (
        <div className="space-y-5">
          {/* SEÇÃO 1: TODOS os serviços da semana */}
          <div className="space-y-3">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <h2 className="text-base font-bold text-gray-800 flex items-center gap-2">
                <Check className="w-4 h-4 text-blue-600" />
                Serviços da Semana
              </h2>
              <span className="text-sm font-semibold text-blue-600">{pagsSemana.length} serviços</span>
            </div>
            <TabelaPagamentos
              lista={pagsSemana}
              onPagar={setPagarModal}
              onDefinirPreco={(p) => setPrecosModal(enriquecerTipoServico(p))}
              onEditarValor={setEditarModal}
              onHistorico={setHistoricoModal}
              onDetalhes={setDetalhesModal}
              onAgendarData={setAgendarDataModal}
              onDelete={handleDelete}
              onMarcarPago={handleMarcarPago}
              onReverterPagamento={handleReverterPagamento}
              alertasDinheiro={alertasDinheiro}
              onDismissAlerta={handleDismissAlerta}
              indicacoes={indicacoesPorCliente}
              onSalvarIndicacao={handleSalvarIndicacao}
              emptyMsg="Nenhum serviço nesta semana"
            />
          </div>

          {/* SEÇÃO 2: Pendências unificadas (atrasados + agendados + parciais + sem preço) */}
          {pagsPendencias.length > 0 && (
            <div
              ref={secaoSemPrecoRef}
              className="space-y-3 rounded-2xl p-3 transition-all"
              style={highlightSecao === 'sempreco' || highlightSecao === 'cobrar'
                ? { background: 'rgba(251,191,36,0.15)', border: '2px solid rgba(251,191,36,0.5)' }
                : { background: 'rgba(234,88,12,0.12)', border: '1px solid rgba(234,88,12,0.3)' }
              }
            >
              <div className="flex items-center justify-between flex-wrap gap-2">
                <h2 className="text-base font-bold text-orange-300 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-orange-400" />
                  Pendências (Atrasados, Agendados, Parciais)
                </h2>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-orange-300 font-semibold">{formatCurrency(totalPendencias)} a receber</span>
                  <span className="text-sm font-semibold text-orange-300">{pagsPendencias.length} itens</span>
                </div>
              </div>
              <TabelaPagamentos
                lista={pagsPendencias}
                onPagar={setPagarModal}
                onDefinirPreco={(p) => setPrecosModal(enriquecerTipoServico(p))}
                onEditarValor={setEditarModal}
                onHistorico={setHistoricoModal}
                onDetalhes={setDetalhesModal}
                onAgendarData={setAgendarDataModal}
                onDelete={handleDelete}
                onMarcarPago={handleMarcarPago}
                onReverterPagamento={handleReverterPagamento}
                alertasDinheiro={alertasDinheiro}
                onDismissAlerta={handleDismissAlerta}
                indicacoes={indicacoesPorCliente}
                onSalvarIndicacao={handleSalvarIndicacao}
                emptyMsg="Nenhuma pendência encontrada"
              />
            </div>
          )}


        </div>
      )}

      {/* Aba: Arquivo */}
      {abaAtiva === 'arquivo' && (
        <div className="space-y-4">
          {/* Cabeçalho do arquivo */}
          <div className="bg-white border border-gray-200 rounded-2xl p-4">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-gray-100 flex items-center justify-center">
                  <Archive className="w-5 h-5 text-gray-500" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-gray-800">Registros Arquivados</h2>
                  <p className="text-xs text-gray-500">Pagamentos arquivados e registros excluídos pela lixeira</p>
                </div>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm text-gray-500">{pagsArquivados.length} registros</span>
                {isAdmin && (
                  <>
                    <Button
                      onClick={handleQuitarSaldosPequenos}
                      variant="outline"
                      className="gap-1.5 h-8 text-xs border-purple-300 text-purple-700 hover:bg-purple-50"
                    >
                      🧹 Quitar Saldos ≤ R$ 5
                    </Button>
                    <Button
                      onClick={handleSincronizarAtendimentosOrfaos}
                      variant="outline"
                      className="gap-1.5 h-8 text-xs border-blue-300 text-blue-700 hover:bg-blue-50"
                    >
                      🔄 Sincronizar Atendimentos Órfãos
                    </Button>
                    <Button
                      onClick={handleRecuperarDividas}
                      variant="outline"
                      className="gap-1.5 h-8 text-xs border-emerald-300 text-emerald-700 hover:bg-emerald-50"
                    >
                      💰 Recuperar Dívidas Arquivadas
                    </Button>
                    <Button
                      onClick={handleArquivarAntigos}
                      variant="outline"
                      className="gap-1.5 h-8 text-xs border-amber-300 text-amber-700 hover:bg-amber-50"
                    >
                      <Archive className="w-3.5 h-3.5" />
                      Arquivar pagos anteriores
                    </Button>
                  </>
                )}
              </div>
            </div>
            <p className="text-xs text-gray-400 mt-3 border-t pt-3">
              Aqui ficam os registros arquivados E os excluídos pela lixeira (marcados como "excluído"). Nada é apagado de verdade — use "Restaurar" para trazer qualquer um de volta.
            </p>
          </div>

          {/* Lista de arquivados */}
          {pagsArquivados.length === 0 ? (
            <div className="bg-white border border-gray-200 rounded-2xl p-10 text-center">
              <Archive className="w-10 h-10 text-gray-300 mx-auto mb-3" />
              <p className="text-gray-500 font-medium">Nenhum registro arquivado</p>
              <p className="text-xs text-gray-400 mt-1">Clique em "Arquivar pagos anteriores" para organizar o sistema</p>
            </div>
          ) : (
            <div className="space-y-2">
              {pagsArquivados.map(p => {
                const dataConc = p.data_conclusao ? format(parseISO(p.data_conclusao), 'dd/MM/yyyy', { locale: ptBR }) : '—';
                const dataPag = p.data_pagamento_completo ? format(parseISO(p.data_pagamento_completo), 'dd/MM/yyyy', { locale: ptBR }) : null;
                return (
                  <div key={p.id} className="bg-white border border-gray-200 rounded-xl px-4 py-3 flex items-center justify-between gap-3 hover:border-gray-300 transition-colors">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className={`w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 ${p.excluido_manual ? 'bg-red-50' : 'bg-green-50'}`}>
                        {p.excluido_manual
                          ? <Trash2 className="w-4 h-4 text-red-500" />
                          : <CheckCircle2 className="w-4 h-4 text-green-500" />}
                      </div>
                      <div className="min-w-0">
                        <p className="font-semibold text-gray-800 text-sm truncate flex items-center gap-1.5">
                          {p.cliente_nome}
                          {p.excluido_manual && (
                            <span className="text-[10px] font-bold text-red-600 bg-red-50 border border-red-200 rounded px-1.5 py-0.5 whitespace-nowrap">
                              excluído
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-gray-400 truncate">{formatTipoServicoCompact(p.tipo_servico)} · Concluído {dataConc}{dataPag ? ` · Pago ${dataPag}` : ''}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3 flex-shrink-0">
                      <span className="text-sm font-bold text-green-600">{formatCurrency(p.valor_total)}</span>
                      {isAdmin && (
                        <button
                          onClick={() => {
                            if (confirm(`Restaurar "${p.cliente_nome}" para a lista principal?`))
                              handleDesarquivar(p);
                          }}
                          className="flex items-center gap-1.5 h-7 px-2.5 rounded-lg border border-gray-200 text-xs text-gray-600 hover:bg-blue-50 hover:border-blue-300 hover:text-blue-700 transition-all"
                          title="Restaurar registro"
                        >
                          <ArchiveRestore className="w-3.5 h-3.5" />
                          Restaurar
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Aba: Relatórios */}
      {abaAtiva === 'relatorio' && (
        <div className="space-y-4">
          {/* Filtros */}
          <div className="bg-white border border-gray-200 rounded-2xl p-4">
            <div className="flex items-center gap-2 text-gray-700 font-semibold mb-3">
              <Filter className="w-4 h-4 text-blue-600" /> Filtros
            </div>
            <div className="flex flex-col gap-3">
              <Select value={relFiltro} onValueChange={setRelFiltro}>
                <SelectTrigger className="h-10 bg-white w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="semana">Semana Atual</SelectItem>
                  <SelectItem value="mes">Mês Atual</SelectItem>
                  <SelectItem value="personalizado">Personalizado</SelectItem>
                  <SelectItem value="todos">Todos</SelectItem>
                </SelectContent>
              </Select>
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                <Input placeholder="Filtrar cliente..." value={relCliente} onChange={e => setRelCliente(e.target.value)} className="pl-9 h-10 bg-white w-full" />
              </div>
            </div>
            {relFiltro === 'personalizado' && (
              <div className="flex flex-col gap-3 mt-3">
                <div><label className="text-xs text-gray-500 mb-1 block">Data início</label><Input type="date" value={relDataInicio} onChange={e => setRelDataInicio(e.target.value)} className="h-10 w-full" /></div>
                <div><label className="text-xs text-gray-500 mb-1 block">Data fim</label><Input type="date" value={relDataFim} onChange={e => setRelDataFim(e.target.value)} className="h-10 w-full" /></div>
              </div>
            )}
          </div>

          {/* Resumo */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {[
              { label: 'Faturado', value: totalRel, color: 'border-gray-200 bg-white text-gray-800' },
              { label: 'Recebido', value: totalPagoRel, color: 'border-green-200 bg-green-50 text-green-700' },
              { label: 'Débito', value: totalRel - totalPagoRel, color: 'border-red-200 bg-red-50 text-red-700' },
            ].map(item => (
              <div key={item.label} className={`rounded-lg border p-3 text-center ${item.color}`}>
                <p className="text-xs text-gray-500 mb-0.5">{item.label}</p>
                <p className="font-bold text-sm">{formatCurrency(item.value)}</p>
                <p className="text-xs text-gray-400 mt-0.5">{pagsRelatorio.length} reg</p>
              </div>
            ))}
          </div>

          <TabelaPagamentos
            lista={pagsRelatorio}
            onPagar={setPagarModal}
            onDefinirPreco={(p) => setPrecosModal(enriquecerTipoServico(p))}
            onEditarValor={setEditarModal}
            onHistorico={setHistoricoModal}
            onDetalhes={setDetalhesModal}
            onAgendarData={setAgendarDataModal}
            onDelete={handleDelete}
            onReverterPagamento={handleReverterPagamento}
            indicacoes={indicacoesPorCliente}
            onSalvarIndicacao={handleSalvarIndicacao}
            emptyMsg="Nenhum registro no período selecionado"
          />
        </div>
      )}

      </>
      )}

      <DefinirPrecoModal open={!!precosModal} onClose={() => setPrecosModal(null)} pagamento={precosModal} pagamentosAtuais={pagamentos} onSave={handleSalvarPrecos} />
      <PagamentoModal open={!!pagarModal} onClose={() => setPagarModal(null)} pagamento={pagarModal} onSave={handleRegistrarPagamento} pagamentosAtuais={pagamentos} syncKey={precosSyncKey} tecnicos={tecnicosFinanceiros} />
      <AgendarDataModal open={!!agendarDataModal} onClose={() => setAgendarDataModal(null)} pagamento={agendarDataModal} onSave={handleAgendarData} />
      <EditarValorModal open={!!editarModal} onClose={() => setEditarModal(null)} pagamento={editarModal} onSave={handleEditarValor} />
      <HistoricoModal open={!!historicoModal} onClose={() => setHistoricoModal(null)} pagamento={historicoModal} />
      <DetalhesClienteModal open={!!detalhesModal} onClose={() => setDetalhesModal(null)} pagamento={detalhesModal} />
      <RelatorioClientesPagamentoModal isOpen={abrirRelatorio} onClose={() => setAbrirRelatorio(false)} pagamentos={pagamentos} servicos={servicosConcluidos} />
      <CompromissoClientePDF isOpen={!!compartilharModal} onClose={() => setCompartilharModal(null)} pagamento={compartilharModal} />

      {/* Confirmação de exclusão da cobrança — a lixeira excluía direto e um
          clique errado sumia com o registro do cliente. */}
      <ConfirmDialog
        open={!!confirmExcluir}
        onClose={() => !excluindo && setConfirmExcluir(null)}
        onConfirm={async () => {
          const alvo = confirmExcluir;
          if (!alvo) return;
          setExcluindo(true);
          try {
            await executarExclusao(alvo);
            setConfirmExcluir(null);
          } finally {
            setExcluindo(false);
          }
        }}
        title="Excluir cobrança do cliente"
        description={(() => {
          if (!confirmExcluir) return '';
          const recs = confirmExcluir._records?.length > 0 ? confirmExcluir._records : [confirmExcluir];
          const total = recs.reduce((s, r) => s + (r.valor_total || 0), 0);
          const pago = recs.reduce((s, r) => s + (r.valor_pago || 0), 0);
          const saldo = Math.max(0, total - pago);
          const linhas = [
            `Excluir a cobrança de "${confirmExcluir.cliente_nome}"?`,
            '',
            `• ${recs.length} registro(s) de serviço`,
            total > 0 ? `• Valor total: ${formatCurrency(total)}` : '• Serviço ainda sem preço definido',
          ];
          if (pago > 0) {
            linhas.push(`• ⚠ Já recebido deste cliente: ${formatCurrency(pago)} — este histórico de pagamento também sai da lista.`);
          }
          if (saldo > 0.01) {
            linhas.push(`• ⚠ Saldo em aberto: ${formatCurrency(saldo)} — você deixará de cobrar este valor.`);
          }
          linhas.push('', 'Nada é apagado do banco: dá para restaurar na aba 📦 Arquivo.');
          return linhas.join('\n');
        })()}
        confirmText={excluindo ? 'Excluindo...' : 'Excluir cobrança'}
        variant="destructive"
        isLoading={excluindo}
      />

      {/* Modal Diagnostico: servicos no Financeiro sem PagamentoCliente */}
      <Dialog open={diagModalOpen} onOpenChange={(v) => !diagSincronizando && setDiagModalOpen(v)}>
        <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              🔍 Diagnóstico — Pagamentos faltantes
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="text-xs text-gray-600 bg-blue-50 border border-blue-100 rounded-lg p-3">
              Mostra <strong>serviços concluídos</strong> (com ou sem comissão) que
              <strong> NÃO têm PagamentoCliente</strong> correspondente. Limitado aos últimos 60 dias.
            </div>
            {servicosOrfaos.length === 0 ? (
              <div className="text-center py-8 text-gray-500">
                ✅ Tudo sincronizado! Nenhum serviço concluído está sem pagamento.
              </div>
            ) : (
              <>
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-sm text-amber-900">
                  <strong>{servicosOrfaos.length} serviço(s) faltando</strong> — "Sincronizar todos" cria a cobrança
                  do cliente <strong>e lança a comissão dos técnicos</strong> que ficou faltando.
                  A coluna Comissões mostra quantas já existem hoje: as que estão em 0 serão lançadas.
                </div>
                <div className="overflow-x-auto border border-gray-200 rounded-lg">
                  <table className="w-full text-xs">
                    <thead className="bg-gray-50 border-b">
                      <tr>
                        <th className="text-left px-3 py-2 font-semibold text-gray-600">Cliente</th>
                        <th className="text-left px-3 py-2 font-semibold text-gray-600">Tipo</th>
                        <th className="text-left px-3 py-2 font-semibold text-gray-600">Data</th>
                        <th className="text-right px-3 py-2 font-semibold text-gray-600">Valor</th>
                        <th className="text-center px-3 py-2 font-semibold text-gray-600">Comissões</th>
                        <th className="text-center px-3 py-2 font-semibold text-gray-600">Atend?</th>
                      </tr>
                    </thead>
                    <tbody>
                      {servicosOrfaos.map(s => (
                        <tr key={s.id} className="border-b border-gray-100 last:border-0 hover:bg-gray-50">
                          <td className="px-3 py-2 font-medium text-gray-800">{s.cliente_nome || '-'}</td>
                          <td className="px-3 py-2 text-gray-600 max-w-[200px] truncate" title={s.tipo_servico}>{s.tipo_servico || '-'}</td>
                          <td className="px-3 py-2 text-gray-500 whitespace-nowrap">
                            {s.data_conclusao ? format(parseISO(s.data_conclusao), 'dd/MM/yyyy', { locale: ptBR }) : '-'}
                            <div className="text-[10px] text-gray-400">{s._diasAtras != null ? `${s._diasAtras} dias atrás` : ''}</div>
                          </td>
                          <td className="px-3 py-2 text-right font-semibold text-gray-700 whitespace-nowrap">
                            {s.valor ? formatCurrency(s.valor) : <span className="text-gray-400 italic">sem preço</span>}
                          </td>
                          <td className="px-3 py-2 text-center">
                            <span className="bg-emerald-100 text-emerald-700 text-[10px] font-bold px-2 py-0.5 rounded-full">
                              {s._comissoes.length}
                            </span>
                          </td>
                          <td className="px-3 py-2 text-center">
                            {s._temAtendimento
                              ? <span className="text-emerald-600 font-bold">✓</span>
                              : <span className="text-red-500 font-bold">✗</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            <div className="flex justify-end gap-2 pt-2 border-t">
              <Button variant="outline" onClick={() => setDiagModalOpen(false)} disabled={diagSincronizando}>Fechar</Button>
              {servicosOrfaos.length > 0 && (
                <Button
                  className="bg-amber-600 hover:bg-amber-700 text-white gap-2"
                  onClick={() => handleSincronizarOrfaos(servicosOrfaos)}
                  disabled={diagSincronizando}
                >
                  {diagSincronizando ? '⏳ Sincronizando...' : `🔄 Sincronizar todos (${servicosOrfaos.length})`}
                </Button>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}