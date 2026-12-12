import React, { useState, useEffect } from 'react';
import axios from 'axios';
import AdminLayout from '../components/AdminLayout';
import { useNotifications } from '../context/NotificationContext';
import {
  FaPhoneAlt, FaTrash, FaCheck,
  FaDownload, FaSpinner, FaClock
} from 'react-icons/fa';

const sanitizePhone = (phone) => String(phone || '').replace(/[^\d+]/g, '');

const EnquiryManager = () => {
  const { refreshEnquiryBadge } = useNotifications();
  const [enquiries, setEnquiries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);

  const fetchEnquiries = async () => {
    setLoading(true);
    try {
      const res = await axios.get('/api/enquiries');
      setEnquiries(res.data);
      refreshEnquiryBadge();
    } catch (err) {
      console.error('Failed to load enquiries inbox:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchEnquiries();
  }, []);

  const handleToggleContacted = async (id, currentStatus) => {
    const nextStatus = currentStatus === 'Marked Contacted' ? 'New' : 'Marked Contacted';
    try {
      await axios.put(`/api/enquiries/${id}/status`, { status: nextStatus });
      fetchEnquiries();
    } catch (err) {
      alert('Failed to update contacted status.');
    }
  };

  const handleDeleteEnquiry = async (id) => {
    if (!window.confirm('Delete this contact message permanently?')) return;
    try {
      await axios.delete(`/api/enquiries/${id}`);
      fetchEnquiries();
    } catch (err) {
      alert('Delete enquiry failed.');
    }
  };

  const handleExportCSV = async () => {
    setExporting(true);
    try {
      const res = await axios.get('/api/enquiries/export/csv', { responseType: 'blob' });
      const url = window.URL.createObjectURL(new Blob([res.data], { type: 'text/csv;charset=utf-8;' }));
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', `sn-infra-enquiries-${new Date().toISOString().slice(0, 10)}.csv`);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      alert('Failed to export enquiries CSV.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <AdminLayout>

      {/* HEADER SECTION */}
      <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-4 text-left">
        <div>
          <h1 className="text-2xl font-black text-slate-800 dark:text-white leading-none mb-2">Enquiries Inbox</h1>
          <p className="text-slate-400 text-xs">Review incoming project queries, call clients directly, and export records.</p>
        </div>
        <button
          onClick={handleExportCSV}
          disabled={exporting}
          className="bg-accent hover:bg-accent-light text-white font-bold text-xs px-5 py-3 rounded-xl shadow flex items-center justify-center gap-2 self-start sm:self-auto"
        >
          <FaDownload /> {exporting ? 'Exporting...' : 'Export to Excel (CSV)'}
        </button>
      </div>

      {loading ? (
        <div className="text-center py-20">
          <FaSpinner className="animate-spin text-secondary mx-auto" size={32} />
          <p className="text-xs text-slate-400 mt-3">Fetching enquiries logs...</p>
        </div>
      ) : (

        // INBOX LISTING
        <div className="bg-white dark:bg-slate-900 border border-slate-200/50 dark:border-slate-800/35 rounded-3xl overflow-hidden shadow-sm text-left">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 dark:bg-slate-950 text-slate-400 text-[10px] uppercase font-bold tracking-widest border-b border-slate-150/40 dark:border-slate-800/40">
                  <th className="p-5">Submitter Details</th>
                  <th className="p-5">Message Notes</th>
                  <th className="p-5">Status</th>
                  <th className="p-5">Received</th>
                  <th className="p-5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                {enquiries.map((item) => {
                  const dialNumber = sanitizePhone(item.phone);
                  return (
                    <tr key={item._id} className="hover:bg-slate-50/50 dark:hover:bg-slate-950/20">
                      <td className="p-5">
                        <h4 className="font-bold text-slate-800 dark:text-white leading-none mb-1.5">{item.name}</h4>
                        <p className="text-[10px] text-slate-400 font-mono mb-1">{item.phone}</p>
                        <p className="text-[10px] text-slate-400 font-mono">{item.email}</p>
                      </td>
                      <td className="p-5 text-slate-500 max-w-xs italic">
                        <p className="line-clamp-2">"{item.message}"</p>
                      </td>
                      <td className="p-5">
                        <span className={`px-2.5 py-1 rounded-md text-[9px] uppercase tracking-widest font-extrabold whitespace-nowrap ${
                          item.status === 'Marked Contacted' ? 'bg-emerald-500/10 text-emerald-500' : 'bg-red-500/10 text-red-500 animate-pulse'
                        }`}>
                          {item.status}
                        </span>
                      </td>
                      <td className="p-5 whitespace-nowrap">
                        <span className="text-[10px] text-slate-400 font-medium flex items-center gap-1.5">
                          <FaClock size={10} />
                          {item.createdAt ? new Date(item.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—'}
                        </span>
                      </td>
                      <td className="p-5 text-right">
                        <div className="flex justify-end items-center gap-2">
                          <button
                            onClick={() => handleToggleContacted(item._id, item.status)}
                            className={`p-2.5 rounded-lg border transition-colors ${
                              item.status === 'Marked Contacted'
                                ? 'bg-emerald-500/10 text-emerald-500 border-emerald-500/25'
                                : 'bg-slate-50 hover:bg-slate-200 dark:bg-slate-950 text-slate-400 border-transparent'
                            }`}
                            title="Mark Contacted / New"
                          >
                            <FaCheck size={12} />
                          </button>
                          {dialNumber ? (
                            <a
                              href={`tel:${dialNumber}`}
                              className="px-3 py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-600 text-white font-bold text-[11px] inline-flex items-center gap-1.5 shadow-sm transition-colors"
                              title={`Call ${item.phone}`}
                            >
                              <FaPhoneAlt size={11} />
                              <span>Call</span>
                            </a>
                          ) : (
                            <span
                              className="px-3 py-2.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-400 text-[11px] inline-flex items-center gap-1.5 cursor-not-allowed"
                              title="No phone number available"
                            >
                              <FaPhoneAlt size={11} />
                              <span>Call</span>
                            </span>
                          )}
                          <button
                            onClick={() => handleDeleteEnquiry(item._id)}
                            className="p-2.5 rounded-lg bg-red-500/10 hover:bg-red-500 hover:text-white text-red-500 transition-colors"
                            title="Delete Enquiry"
                          >
                            <FaTrash size={12} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {enquiries.length === 0 && (
                  <tr>
                    <td colSpan="5" className="text-center p-10 text-slate-400 font-semibold">
                      Inbox is empty. No enquiries submitted.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

      )}

    </AdminLayout>
  );
};

export default EnquiryManager;
